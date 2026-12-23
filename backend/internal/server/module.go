package server

import (
	"context"
	"sync"
	"time"
)

// Each ported Node module adds its register function here from an init() in its own file:
//
//	func init() { modules = append(modules, (*App).registerKds) }
//
// so modules never need to edit a shared list.
var modules []func(a *App, rt *router)

// afterModules run once every module has registered, for a module that wraps another module's hook
// (Node registers in a fixed order; Go's init() order follows file names).
var afterModules []func(a *App)

// job is background work that runs on a timer for every location (Node's setInterval + forEachLocation).
type job struct {
	name  string
	key   string // autopilot_jobs.json: the switch the owner sees
	every time.Duration
	fn    func(c *C) error
	mu    sync.Mutex
}

// every registers a background job; call it from a module's register function. Every job must be listed in
// autopilot_jobs.json, which gives it the key, name and description the owner sees (autopilot.go).
func (a *App) every(name string, d time.Duration, fn func(c *C) error) {
	m, ok := jobMetaRun[name]
	if !ok {
		panic("background job " + name + " is not listed in autopilot_jobs.json")
	}
	a.jobs = append(a.jobs, &job{name: name, key: m.Key, every: d, fn: fn})
}

// startJobs runs each job on its timer, unless the owner switched it off (runJob checks).
func (a *App) startJobs(ctx context.Context) {
	for _, j := range a.jobs {
		j := j
		go func() {
			t := time.NewTicker(j.every)
			defer t.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-t.C:
					a.runJob(ctx, j, false)
				}
			}
		}()
	}
}
