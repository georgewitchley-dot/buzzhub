package server

import (
	"archive/zip"
	"bytes"
	"crypto"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"os"
	"strconv"
	"strings"
	"time"
)

// Apple Wallet passes (club.js applePass, which used passkit-generator): pass.json + icons,
// a SHA-1 manifest, and a detached PKCS#7 signature of the manifest made with the pass
// certificate (the WWDR intermediate is included).

func clubPEMEnv(k string) []byte { return []byte(strings.ReplaceAll(os.Getenv(k), `\n`, "\n")) }

func clubParseCert(b []byte) (*x509.Certificate, error) {
	blk, _ := pem.Decode(b)
	if blk == nil {
		return nil, errors.New("bad certificate PEM")
	}
	return x509.ParseCertificate(blk.Bytes)
}

func clubParseKey(b []byte, pass string) (*rsa.PrivateKey, error) {
	blk, _ := pem.Decode(b)
	if blk == nil {
		return nil, errors.New("bad key PEM")
	}
	der := blk.Bytes
	//lint:ignore SA1019 legacy PEM encryption is what openssl writes for these keys
	if x509.IsEncryptedPEMBlock(blk) { //nolint:staticcheck
		var err error
		if der, err = x509.DecryptPEMBlock(blk, []byte(pass)); err != nil { //nolint:staticcheck
			return nil, err
		}
	}
	if k, err := x509.ParsePKCS1PrivateKey(der); err == nil {
		return k, nil
	}
	k, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, err
	}
	rk, ok := k.(*rsa.PrivateKey)
	if !ok {
		return nil, errors.New("pass key must be RSA")
	}
	return rk, nil
}

var (
	clubOIDData        = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 7, 1}
	clubOIDSignedData  = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 7, 2}
	clubOIDContentType = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 3}
	clubOIDDigest      = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 4}
	clubOIDSigningTime = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 5}
	clubOIDSHA256      = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 2, 1}
	clubOIDRSA         = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 1}
)

type clubAttr struct {
	Type  asn1.ObjectIdentifier
	Value asn1.RawValue `asn1:"set"`
}
type clubIssuerSerial struct {
	Issuer asn1.RawValue
	Serial *big.Int
}
type clubSignerInfo struct {
	Version      int
	IssuerSerial clubIssuerSerial
	DigestAlg    pkix.AlgorithmIdentifier
	SignedAttrs  asn1.RawValue
	SignatureAlg pkix.AlgorithmIdentifier
	Signature    []byte
}
type clubEncap struct{ Type asn1.ObjectIdentifier }
type clubSignedData struct {
	Version      int
	DigestAlgs   []pkix.AlgorithmIdentifier `asn1:"set"`
	Encap        clubEncap
	Certificates asn1.RawValue
	SignerInfos  []clubSignerInfo `asn1:"set"`
}
type clubContentInfo struct {
	Type    asn1.ObjectIdentifier
	Content asn1.RawValue // [0] EXPLICIT, built by hand
}

func clubSet(v any) (asn1.RawValue, error) {
	b, err := asn1.Marshal(v)
	if err != nil {
		return asn1.RawValue{}, err
	}
	return asn1.RawValue{FullBytes: b}, nil
}

// clubSign makes a detached CMS SignedData (SHA-256, RSA) over data.
func clubSign(data []byte, cert, wwdr *x509.Certificate, key *rsa.PrivateKey) ([]byte, error) {
	sum := sha256.Sum256(data)
	ct, _ := clubSet(clubOIDData)
	dg, _ := clubSet(sum[:])
	st, _ := clubSet(time.Now().UTC())
	attrs := []clubAttr{{clubOIDContentType, ct}, {clubOIDDigest, dg}, {clubOIDSigningTime, st}}
	// DER of SET OF Attribute: what gets signed (tag 0x31)
	var inner []byte
	for _, a := range attrs {
		b, err := asn1.Marshal(struct {
			Type  asn1.ObjectIdentifier
			Value asn1.RawValue
		}{a.Type, asn1.RawValue{Class: 0, Tag: 17, IsCompound: true, Bytes: a.Value.FullBytes}})
		if err != nil {
			return nil, err
		}
		inner = append(inner, b...)
	}
	setDER, err := asn1.Marshal(asn1.RawValue{Class: 0, Tag: 17, IsCompound: true, Bytes: inner})
	if err != nil {
		return nil, err
	}
	h := sha256.Sum256(setDER)
	sig, err := rsa.SignPKCS1v15(nil, key, crypto.SHA256, h[:])
	if err != nil {
		return nil, err
	}
	sha := pkix.AlgorithmIdentifier{Algorithm: clubOIDSHA256, Parameters: asn1.NullRawValue}
	si := clubSignerInfo{Version: 1, IssuerSerial: clubIssuerSerial{asn1.RawValue{FullBytes: cert.RawIssuer}, cert.SerialNumber}, DigestAlg: sha,
		SignedAttrs:  asn1.RawValue{Class: 2, Tag: 0, IsCompound: true, Bytes: inner},
		SignatureAlg: pkix.AlgorithmIdentifier{Algorithm: clubOIDRSA, Parameters: asn1.NullRawValue}, Signature: sig}
	certs := append(append([]byte{}, cert.Raw...), wwdr.Raw...)
	sd := clubSignedData{Version: 1, DigestAlgs: []pkix.AlgorithmIdentifier{sha}, Encap: clubEncap{clubOIDData},
		Certificates: asn1.RawValue{Class: 2, Tag: 0, IsCompound: true, Bytes: certs}, SignerInfos: []clubSignerInfo{si}}
	sdDER, err := asn1.Marshal(sd)
	if err != nil {
		return nil, err
	}
	return asn1.Marshal(clubContentInfo{Type: clubOIDSignedData, Content: asn1.RawValue{Class: 2, Tag: 0, IsCompound: true, Bytes: sdDER}})
}

func (c *C) clubApplePass(card *clubCard, base, iconPath string) ([]byte, error) {
	icon, _ := os.ReadFile(iconPath)
	hex6 := strings.TrimPrefix(card.Accent, "#")
	ch := func(i int) int64 {
		if len(hex6) < i+2 {
			return 0
		}
		n, _ := strconv.ParseInt(hex6[i:i+2], 16, 64)
		return n
	}
	label := "Member"
	if card.Kind == "gift" {
		label = "Gift card"
	}
	sec := []any{}
	for i, f := range card.Fields {
		if i >= 3 {
			break
		}
		sec = append(sec, reachObj{{"key", fmt.Sprintf("f%d", i)}, {"label", f["label"]}, {"value", f["value"]}})
	}
	pj := reachObj{{"formatVersion", 1}, {"passTypeIdentifier", os.Getenv("APPLE_PASS_TYPE_ID")}, {"teamIdentifier", os.Getenv("APPLE_TEAM_ID")},
		{"serialNumber", c.Slug() + "-" + card.Token}, {"organizationName", c.S()["business_name"]}, {"description", card.Title},
		{"backgroundColor", fmt.Sprintf("rgb(%d, %d, %d)", ch(0), ch(2), ch(4))}, {"foregroundColor", "rgb(20,20,24)"}, {"labelColor", "rgb(40,40,48)"},
		{"storeCard", reachObj{{"primaryFields", []any{reachObj{{"key", "name"}, {"label", label}, {"value", card.Name}}}}, {"secondaryFields", sec},
			{"backFields", []any{reachObj{{"key", "link"}, {"label", "Your card online"}, {"value", base + "/w/" + card.Token}}}}}},
		{"barcodes", []any{reachObj{{"format", "PKBarcodeFormatQR"}, {"message", card.QR}, {"messageEncoding", "iso-8859-1"}}}}}
	files := []struct {
		name string
		data []byte
	}{{"pass.json", []byte(reachJSON(pj))}, {"icon.png", icon}, {"icon@2x.png", icon}, {"logo.png", icon}}
	manifest := reachObj{}
	for _, f := range files {
		s := sha1.Sum(f.data)
		manifest = append(manifest, reachKV{f.name, hex.EncodeToString(s[:])})
	}
	mj := []byte(reachJSON(manifest))
	cert, err := clubParseCert(clubPEMEnv("APPLE_PASS_CERT"))
	if err != nil {
		return nil, err
	}
	wwdr, err := clubParseCert(clubPEMEnv("APPLE_WWDR_CERT"))
	if err != nil {
		return nil, err
	}
	key, err := clubParseKey(clubPEMEnv("APPLE_PASS_KEY"), os.Getenv("APPLE_PASS_KEY_PASSPHRASE"))
	if err != nil {
		return nil, err
	}
	sig, err := clubSign(mj, cert, wwdr, key)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name string, data []byte) error {
		w, err := zw.Create(name)
		if err == nil {
			_, err = w.Write(data)
		}
		return err
	}
	for _, f := range files {
		if err := add(f.name, f.data); err != nil {
			return nil, err
		}
	}
	if err := add("manifest.json", mj); err != nil {
		return nil, err
	}
	if err := add("signature", sig); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
