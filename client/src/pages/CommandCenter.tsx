import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { api, applyAccent, connectStaff, money, playChime, registerSW, useLenis } from '../lib';
import { pendingSales, syncQueue } from '../offline';
import { Icon, Puck, useToast } from '../ui';
import Lock from './Lock';
import Setup from './Setup';
import Dashboard from './Dashboard';
import Waitlist from './Waitlist';
import Floor from './Floor';
import Register from './Register';
import Orders from './Orders';
import { MenuAdmin, StaffAdmin, SettingsAdmin, AuditLog } from './Admin';
import Bookings from './Bookings';
import Kitchen from './Kitchen';
import Reports from './Reports';
import Cash from './Cash';
import Shifts from './Shifts';
import Security from './Security';
import { FeedbackAdmin } from './Feedback';
import Locations, { switchLocation } from './Locations';
import { GiftCards, Inventory } from './Commerce';
import { Marketing, Tips } from './Team';
import { Insights, Payroll, Purchasing } from './Back';
import { Deliveries, PaymentClaims } from './Field';
import { Catering, Memberships } from './Club';
import { CateringScale } from './CateringScale';
import { Chats, MyShifts, Performance, useUnreadChats } from './People';
import { Checklists, Deposits, Events, Prep } from './House';
import { Deals, Goals, Training } from './Plus';
import { Labels, Waste } from './More';
import { Office } from './Office';
import { Counter } from './Counter';
import { Lineup, MenuEngineeringPage, Mileage, Prices, Recipes, Sections } from './Huddle';
import { Celebrations, DeliveryProblems, WaitAccuracy } from './Upkeep';
import { Equipment, LogBanner, LogBook, SupplierBills, TableCalls, TipOuts, WeeklyReport } from './Owner';
import { LicenseBanner } from './License';
import { Safe, StockCount } from './Smart';
import { OnClockChip } from './Clock';
import { Rooms, TableTurns, UseFirst } from './Crew';
import { KitchenSpeed } from './Pace';
import { LaborByArea } from './Line';
import { OrderPad } from './Run';
import { Coaching } from './Table';
import { AllergenChart, CashFlow, Certificates, DeliveryZones, SalesTax } from './Desk';
import { DevicesPage } from './Devices';
import { VipCard } from './Station';
import { BarInventory, BreakCompliance, Breakage, Chemicals, FryerOil, Incidents, Linens, SideworkPage, Tastings, Valet } from './Sidework';
import { EventSheets, Kegs, ManagerOnDuty, Minors, StandingOrders, Tanks, WineCellar } from './Backbar';
import { DeliveryPayouts, SafetyGear } from './Safety';
import { InspectorBinder } from './InspectorBinder';
import { RestGaps, RestroomRounds, StaffSurvey, TipCredit } from './TeamCare';
import { CloseMonths, LocalEvents, RecurringBills, StorageMap, VoidsComps } from './Books';
import { ProfitLoss } from './ProfitLoss';
import { Handbook, Leavers, OpenShifts, Timesheets } from './TeamDesk';
import { Cooling, EightySix, GuestNeeds, Reviews } from './FloorLog';
import { SectionHistory } from './SectionHistory';
import { FoodCost, PriceSim, PurchaseBudget, PaidOuts, TimeOffBank, Recalls } from './Ledger';
import { HouseAccounts, CheckBacks, BookingWishes } from './GuestDesk';
import { PestLog, DriverCash, CompLimits, Blackouts, PremiumPay } from './Backroom';
import { SpendPerGuest, AppPrices, PrixFixe, ThemeNights } from './MenuPlus';
import { Walkouts, ServerCashout, OvertimeRequests, EmployeeDiscounts, CaterGear } from './Frontline';
import { MenuSeasons, DishLaunches, Inspections, DormantGiftCards, AttachRate } from './MenuLife';
import { CheckFees, Pairings, LostSales, CashDrops } from './CheckAdds';
import { Hiring, MysteryShops, Shoutouts } from './TeamCycle';
import { DrawerCounts, LineCleaning, Merchandise, RecipeHistory, TipAdjustments } from './OpsBook';
import { InterviewKits, PayAdvances, ReferralBonuses, ShadowShifts } from './CrewPath';
import { FairSchedule, HoursWanted, PayRates, ServiceLog } from './ShiftRules';
import { Donations, Meters, NoShows, Substitutions, SupplierContracts } from './BackLine';
import WatchReports from './WatchReports';
import { WatchAlerts } from './WatchAlerts';
import { PriceDesk } from './PriceDesk';
import { SentEmails } from './SentEmails';
import { ACCOUNTANT_PAGES, AccountantHome, AccountantInvoices } from './Accountant';
import { PettyCash } from './PettyCash';

const Ctx = createContext(null);
export const useCC = () => useContext(Ctx);

/** Fetch data and refetch whenever the server says a scope changed. */
export function useLive(scopes, fetcher, deps = []) {
  const { socket } = useCC();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const fRef = useRef(fetcher); fRef.current = fetcher;
  const load = useCallback(() => fRef.current().then((d) => { setData(d); setError(null); }).catch(setError), []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, deps);
  useEffect(() => {
    if (!socket) return;
    const on = ({ scope }) => { if (scopes.includes(scope)) load(); };
    socket.on('sync', on); socket.on('connect', load);
    return () => { socket.off('sync', on); socket.off('connect', load); };
  }, [socket, load, scopes.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  return [data, load, error];
}

const NAV = [
  { g: 'today', to: '/', icon: 'home', label: 'Overview', end: true },
  { g: 'today', to: '/insights', icon: 'chart', label: 'Insights', min: 'manager' },
  { g: 'today', to: '/locations', icon: 'pin', label: 'All locations', min: 'manager' },
  { g: 'front', to: '/waitlist', icon: 'list', label: 'Waitlist', count: true },
  { g: 'front', to: '/wait-accuracy', icon: 'clock', label: 'Wait accuracy', min: 'manager' },
  { g: 'front', to: '/valet', icon: 'ticket', label: 'Valet and coats' },
  { g: 'front', to: '/chats', icon: 'bell', label: 'Messages', chat: true, when: (s) => s?.chat_enabled === '1' },
  { g: 'front', to: '/bookings', icon: 'calendar', label: 'Bookings', when: (s) => s?.booking_enabled === '1' },
  { g: 'front', to: '/booking-waitlist', icon: 'list', label: 'Waiting for a booking', min: 'manager', when: (s) => s?.booking_enabled === '1' },
  { g: 'front', to: '/no-shows', icon: 'calendar', label: 'No-shows', min: 'manager', when: (s) => s?.booking_enabled === '1' },
  { g: 'front', to: '/floor', icon: 'floor', label: 'Floor', when: (s) => s?.business_type !== 'service' },
  { g: 'front', to: '/sections', icon: 'floor', label: 'Floor sections', when: (s) => s?.business_type === 'restaurant' },
  { g: 'front', to: '/section-history', icon: 'chart', label: 'Section history', min: 'manager', when: (s) => s?.business_type === 'restaurant' },
  { g: 'front', to: '/checkbacks', icon: 'check', label: 'Check-backs', when: (s) => s?.business_type === 'restaurant' && s?.checkback_minutes !== '0' },
  { g: 'front', to: '/deliveries', icon: 'pin', label: 'Deliveries', when: (s) => s?.online_enabled === '1' && s?.online_delivery === '1' },
  { g: 'front', to: '/guest-needs', icon: 'staff', label: 'High chairs and access' },
  { g: 'front', to: '/rooms', icon: 'calendar', label: 'Private rooms', min: 'manager' },
  { g: 'front', to: '/event-sheets', icon: 'list', label: 'Event sheets' },
  { g: 'front', to: '/delivery-zones', icon: 'pin', label: 'Delivery zones', min: 'manager', when: (s) => s?.online_delivery === '1' },
  { g: 'sell', to: '/register', icon: 'register', label: 'Register' },
  { g: 'sell', to: '/orders', icon: 'ticket', label: 'Orders' },
  { g: 'sell', to: '/pad', icon: 'register', label: 'Server station', when: (s) => s?.business_type === 'restaurant' },
  { g: 'sell', to: '/cash', icon: 'cash', label: 'Cash drawer' },
  { g: 'sell', to: '/house-accounts', icon: 'cash', label: 'House accounts' },
  { g: 'sell', to: '/set-menus', icon: 'menu', label: 'Set menus', when: (s) => s?.business_type !== 'service' },
  { g: 'sell', to: '/driver-cash', icon: 'cash', label: 'Driver cash check-out', min: 'manager', when: (s) => s?.online_delivery === '1' },
  { g: 'sell', to: '/paid-outs', icon: 'cash', label: 'Paid-outs', min: 'manager' },
  { g: 'sell', to: '/safe', icon: 'lock', label: 'Safe', min: 'manager', when: (s) => s?.safe_log_enabled === '1' },
  { g: 'sell', to: '/giftcards', icon: 'gift', label: 'Gift cards', min: 'manager' },
  { g: 'sell', to: '/server-cashout', icon: 'cash', label: 'Server cash-out', min: 'manager', when: (s) => s?.business_type === 'restaurant' },
  { g: 'sell', to: '/cash-drops', icon: 'cash', label: 'Cash drops', min: 'manager' },
  { g: 'sell', to: '/drawer-counts', icon: 'cash', label: 'Drawer counts', min: 'manager' },
  { g: 'sell', to: '/tip-adjustments', icon: 'cash', label: 'Tip adjustments', min: 'manager' },
  { g: 'sell', to: '/lost-sales', icon: 'list', label: 'Lost sales' },
  { g: 'sell', to: '/walkouts', icon: 'shield', label: 'Walkouts', min: 'manager', when: (s) => s?.business_type !== 'service' },
  { g: 'sell', to: '/service-log', icon: 'glass', label: 'Alcohol service log' },
  { g: 'sell', to: '/employee-discount', icon: 'gift', label: 'Employee discount', min: 'manager' },
  { g: 'sell', to: '/counter', icon: 'register', label: 'Counter tools' },
  { g: 'kitchen', to: '/kitchen', icon: 'flame', label: 'Kitchen', when: (s) => s?.business_type !== 'service' },
  { g: 'kitchen', to: '/cooling', icon: 'flame', label: 'Cooling log', when: (s) => s?.business_type !== 'service' },
  { g: 'kitchen', to: '/allergens-chart', icon: 'list', label: 'Allergen chart' },
  { g: 'kitchen', to: '/substitutions', icon: 'list', label: 'Ingredient swaps' },
  { g: 'kitchen', to: '/waste', icon: 'box', label: 'Waste' },
  { g: 'kitchen', to: '/recalls', icon: 'shield', label: 'Product recalls', min: 'manager' },
  { g: 'kitchen', to: '/pest-log', icon: 'shield', label: 'Pest control log' },
  { g: 'kitchen', to: '/use-first', icon: 'box', label: 'Use first' },
  { g: 'kitchen', to: '/labels', icon: 'print', label: 'Labels' },
  { g: 'kitchen', to: '/prep', icon: 'flame', label: 'Prep list', when: (s) => s?.business_type !== 'service' },
  { g: 'kitchen', to: '/recipes', icon: 'list', label: 'Recipe cards' },
  { g: 'kitchen', to: '/recipe-history', icon: 'list', label: 'Recipe history', min: 'manager' },
  { g: 'kitchen', to: '/tastings', icon: 'star', label: 'Tastings' },
  { g: 'kitchen', to: '/new-dishes', icon: 'star', label: 'New dishes', min: 'manager' },
  { g: 'kitchen', to: '/health-inspections', icon: 'shield', label: 'Health inspections', min: 'manager' },
  { g: 'kitchen', to: '/fryer-oil', icon: 'flame', label: 'Fryer oil', when: (s) => s?.business_type !== 'service' },
  { g: 'kitchen', to: '/kitchen-speed', icon: 'flame', label: 'Kitchen speed', min: 'manager', when: (s) => s?.business_type !== 'service' },
  { g: 'stock', to: '/menu', icon: 'menu', label: 'Menu', min: 'manager' },
  { g: 'stock', to: '/price-desk', icon: 'cash', label: 'Prices and reviews', min: 'manager' },
  { g: 'stock', to: '/pairings', icon: 'star', label: 'Pairings', min: 'manager' },
  { g: 'stock', to: '/check-fees', icon: 'cash', label: 'Check fees', min: 'manager' },
  { g: 'stock', to: '/merchandise', icon: 'bag', label: 'Merchandise', min: 'manager' },
  { g: 'stock', to: '/deals', icon: 'gift', label: 'Deals', min: 'manager' },
  { g: 'stock', to: '/inventory', icon: 'box', label: 'Inventory', min: 'manager' },
  { g: 'stock', to: '/count', icon: 'qr', label: 'Stock count', min: 'manager' },
  { g: 'stock', to: '/storage-map', icon: 'box', label: 'Storage map', min: 'manager' },
  { g: 'stock', to: '/purchasing', icon: 'bag', label: 'Purchasing', min: 'manager' },
  { g: 'stock', to: '/supplier-prices', icon: 'bag', label: 'Supplier prices', min: 'manager' },
  { g: 'stock', to: '/supplier-contracts', icon: 'bag', label: 'Supplier contracts', min: 'manager' },
  { g: 'stock', to: '/standing-orders', icon: 'bag', label: 'Standing orders', min: 'manager' },
  { g: 'stock', to: '/delivery-problems', icon: 'bag', label: 'Delivery problems', min: 'manager' },
  { g: 'stock', to: '/breakage', icon: 'glass', label: 'Breakage' },
  { g: 'stock', to: '/bar-inventory', icon: 'glass', label: 'Bar inventory', min: 'manager' },
  { g: 'stock', to: '/wine-cellar', icon: 'glass', label: 'Wine cellar' },
  { g: 'stock', to: '/kegs', icon: 'glass', label: 'Draft beer' },
  { g: 'stock', to: '/line-cleaning', icon: 'glass', label: 'Line cleaning' },
  { g: 'stock', to: '/linens', icon: 'box', label: 'Linen service', min: 'manager' },
  { g: 'stock', to: '/eighty-six', icon: 'chart', label: '86 history', min: 'manager' },
  { g: 'stock', to: '/menu-engineering', icon: 'chart', label: 'Menu engineering', min: 'manager' },
  { g: 'stock', to: '/seasonal-menu', icon: 'menu', label: 'Seasonal menu', min: 'manager' },
  { g: 'stock', to: '/food-cost', icon: 'chart', label: 'Food cost: recipes vs counts', min: 'manager' },
  { g: 'stock', to: '/price-sim', icon: 'chart', label: 'Price simulator', min: 'manager' },
  { g: 'stock', to: '/app-prices', icon: 'chart', label: 'Delivery app prices', min: 'manager' },
  { g: 'stock', to: '/purchase-budget', icon: 'chart', label: 'Purchase budget', min: 'owner' },
  { g: 'stock', to: '/supplier-bills', icon: 'bag', label: 'Supplier bills', min: 'owner' },
  { g: 'team', to: '/training', icon: 'star', label: 'Training' },
  { g: 'team', to: '/shadow-shifts', icon: 'staff', label: 'Shadow shifts' },
  { g: 'team', to: '/certificates', icon: 'check', label: 'Certificates' },
  { g: 'team', to: '/overtime-requests', icon: 'clock', label: 'Overtime requests', min: 'manager' },
  { g: 'team', to: '/shifts', icon: 'clock', label: 'Shifts' },
  { g: 'team', to: '/fair-schedule', icon: 'calendar', label: 'Fair schedule', min: 'manager' },
  { g: 'team', to: '/my-shifts', icon: 'calendar', label: 'My shifts' },
  { g: 'team', to: '/hours-wanted', icon: 'clock', label: 'Hours wanted' },
  { g: 'team', to: '/open-shifts', icon: 'calendar', label: 'Open shifts' },
  { g: 'team', to: '/handbook', icon: 'list', label: 'Staff handbook' },
  { g: 'team', to: '/lineup', icon: 'list', label: 'Pre-shift lineup' },
  { g: 'team', to: '/manager-on-duty', icon: 'shield', label: 'Manager on duty' },
  { g: 'team', to: '/celebrations', icon: 'star', label: 'Birthdays' },
  { g: 'team', to: '/sidework', icon: 'check', label: 'Sidework' },
  { g: 'team', to: '/timesheets', icon: 'check', label: 'Timesheet sign-off', min: 'manager' },
  { g: 'team', to: '/time-off-bank', icon: 'clock', label: 'Paid time off', min: 'manager' },
  { g: 'team', to: '/blackouts', icon: 'calendar', label: 'Time-off blackouts', min: 'manager' },
  { g: 'team', to: '/holiday-pay', icon: 'cash', label: 'Holiday pay', min: 'owner' },
  { g: 'team', to: '/hiring', icon: 'staff', label: 'Hiring', min: 'manager' },
  { g: 'team', to: '/interview-scorecards', icon: 'star', label: 'Interview scorecards', min: 'manager' },
  { g: 'team', to: '/referral-bonuses', icon: 'gift', label: 'Referral bonuses', min: 'manager' },
  { g: 'team', to: '/shoutouts', icon: 'star', label: 'Shout-outs' },
  { g: 'team', to: '/leavers', icon: 'staff', label: 'Leaving checklist', min: 'manager' },
  { g: 'team', to: '/break-compliance', icon: 'clock', label: 'Missed meal breaks', min: 'manager' },
  { g: 'team', to: '/rest-gaps', icon: 'clock', label: 'Rest between shifts', min: 'manager' },
  { g: 'team', to: '/staff-survey', icon: 'star', label: 'Staff survey', min: 'manager' },
  { g: 'team', to: '/minors', icon: 'staff', label: 'Staff under 18', min: 'manager' },
  { g: 'team', to: '/mileage', icon: 'pin', label: 'Driver mileage', when: (s) => s?.online_delivery === '1' },
  { g: 'team', to: '/performance', icon: 'star', label: 'Team performance', min: 'manager' },
  { g: 'team', to: '/tips', icon: 'cash', label: 'Tips', min: 'manager' },
  { g: 'team', to: '/tipouts', icon: 'cash', label: 'Tip-outs', min: 'manager' },
  { g: 'team', to: '/tip-credit', icon: 'cash', label: 'Tip credit check', min: 'owner' },
  { g: 'team', to: '/payroll', icon: 'clock', label: 'Payroll', min: 'owner' },
  { g: 'team', to: '/pay-rates', icon: 'cash', label: 'Pay rates', min: 'owner' },
  { g: 'team', to: '/pay-advances', icon: 'cash', label: 'Pay advances', min: 'owner' },
  { g: 'team', to: '/labor-areas', icon: 'chart', label: 'Labor by area', min: 'owner', when: (s) => s?.business_type !== 'service' },
  { g: 'team', to: '/coaching', icon: 'star', label: 'Server coaching', min: 'manager' },
  { g: 'team', to: '/staff', icon: 'staff', label: 'Staff', min: 'manager' },
  { g: 'guests', to: '/feedback', icon: 'star', label: 'Feedback', min: 'manager', when: (s) => s?.feedback_enabled === '1' },
  { g: 'guests', to: '/mystery-shopper', icon: 'star', label: 'Mystery shopper', min: 'manager' },
  { g: 'guests', to: '/reviews', icon: 'star', label: 'Online reviews', min: 'manager' },
  { g: 'guests', to: '/goals', icon: 'chart', label: 'Goals and contests', min: 'manager' },
  { g: 'guests', to: '/marketing', icon: 'bell', label: 'Marketing', min: 'manager' },
  { g: 'guests', to: '/memberships', icon: 'star', label: 'Memberships', min: 'manager' },
  { g: 'guests', to: '/catering', icon: 'calendar', label: 'Catering', min: 'manager' },
  { g: 'guests', to: '/catering-scale', icon: 'list', label: 'Scale for catering', min: 'manager' },
  { g: 'guests', to: '/catering-gear', icon: 'box', label: 'Catering equipment', min: 'manager' },
  { g: 'guests', to: '/local-events', icon: 'calendar', label: 'Local events', min: 'manager' },
  { g: 'guests', to: '/donations', icon: 'gift', label: 'Donations', min: 'manager' },
  { g: 'guests', to: '/theme-nights', icon: 'star', label: 'Theme nights' },
  { g: 'guests', to: '/ticketing', icon: 'ticket', label: 'Events', min: 'manager' },
  { g: 'money', to: '/reports', icon: 'chart', label: 'Reports', min: 'manager' },
  { g: 'money', to: '/deposits', icon: 'cash', label: 'Bank deposits', min: 'owner' },
  { g: 'money', to: '/petty-cash', icon: 'cash', label: 'Petty cash', min: 'manager' },
  { g: 'money', to: '/delivery-apps', icon: 'pin', label: 'Delivery app payouts', min: 'manager' },
  { g: 'money', to: '/spend-per-guest', icon: 'chart', label: 'Spend per guest', min: 'manager', when: (s) => s?.business_type === 'restaurant' },
  { g: 'money', to: '/comp-limits', icon: 'shield', label: 'Comp allowance', min: 'manager' },
  { g: 'money', to: '/report', icon: 'chart', label: 'Weekly report', min: 'owner' },
  { g: 'money', to: '/table-turns', icon: 'floor', label: 'Table turns', min: 'manager', when: (s) => s?.business_type !== 'service' },
  { g: 'money', to: '/voids-comps', icon: 'chart', label: 'Voids and comps', min: 'manager' },
  { g: 'money', to: '/watch-reports', icon: 'shield', label: 'Staff and guest watch', min: 'manager' },
  { g: 'money', to: '/attach-rate', icon: 'chart', label: 'Attach rate', min: 'manager' },
  { g: 'money', to: '/dormant-gift-cards', icon: 'gift', label: 'Dormant gift cards', min: 'manager' },
  { g: 'money', to: '/recurring-bills', icon: 'calendar', label: 'Recurring bills', min: 'owner' },
  { g: 'money', to: '/close-months', icon: 'lock', label: 'Close a month', min: 'manager' },
  { g: 'money', to: '/cash-flow', icon: 'chart', label: 'Cash flow', min: 'owner' },
  { g: 'money', to: '/profit-loss', icon: 'chart', label: 'Profit and loss', min: 'manager' },
  { g: 'money', to: '/sales-tax', icon: 'cash', label: 'Sales tax', min: 'manager' },
  { g: 'money', to: '/watch-alerts', icon: 'bell', label: 'Watch alerts', min: 'manager' },
  { g: 'upkeep', to: '/checklists', icon: 'list', label: 'Checklists' },
  { g: 'upkeep', to: '/logbook', icon: 'list', label: 'Log book' },
  { g: 'upkeep', to: '/equipment', icon: 'gear', label: 'Equipment' },
  { g: 'upkeep', to: '/tanks', icon: 'flame', label: 'Gas tanks' },
  { g: 'upkeep', to: '/rounds', icon: 'check', label: 'Restroom rounds' },
  { g: 'upkeep', to: '/safety-gear', icon: 'shield', label: 'Fire and safety gear' },
  { g: 'upkeep', to: '/inspector-binder', icon: 'print', label: 'Inspector binder', min: 'manager' },
  { g: 'upkeep', to: '/chemicals', icon: 'shield', label: 'Chemical safety' },
  { g: 'upkeep', to: '/incidents', icon: 'shield', label: 'Incident reports' },
  { g: 'upkeep', to: '/office', icon: 'box', label: 'Back office' },
  { g: 'upkeep', to: '/meters', icon: 'chart', label: 'Utility meters', min: 'manager' },
  { g: 'admin', to: '/security', icon: 'shield', label: 'Security', min: 'manager' },
  { g: 'admin', to: '/devices', icon: 'print', label: 'Devices', min: 'manager' },
  { g: 'admin', to: '/sent-emails', icon: 'bell', label: 'Sent emails', min: 'manager' },
  { g: 'admin', to: '/settings', icon: 'gear', label: 'Settings', min: 'manager' },
];
const NAV_GROUPS = [
  { key: 'today', label: '' },
  { key: 'front', label: 'Front of house' },
  { key: 'sell', label: 'Sell and pay' },
  { key: 'kitchen', label: 'Kitchen' },
  { key: 'stock', label: 'Menu and stock' },
  { key: 'team', label: 'Team' },
  { key: 'guests', label: 'Guests and marketing' },
  { key: 'money', label: 'Money and reports' },
  { key: 'upkeep', label: 'Upkeep and back office' },
  { key: 'admin', label: 'Admin' },
];
const RANK = { accountant: 0, staff: 1, manager: 2, owner: 3 };
/** An accountant (round 60, read-only) sees only these pages. */
const ACCOUNTANT_NAV = [{ g: 'today', to: '/', icon: 'home', label: 'Overview', end: true }, ...ACCOUNTANT_PAGES.map((p) => ({ g: 'money', to: p.to, icon: p.icon, label: p.label }))];

/** The left rail: pages grouped by what part of the business they run, each group folds away, plus a quick find. */
function SideNav({ nav, waitCount, unread }: { nav: any[]; waitCount: number; unread: number }) {
  const loc = useLocation();
  const [q, setQ] = useState('');
  const [closed, setClosed] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem('bh_nav_closed') || '[]'); } catch { return []; } });
  const toggle = (k: string) => setClosed((c) => { const n = c.includes(k) ? c.filter((x) => x !== k) : [...c, k]; try { localStorage.setItem('bh_nav_closed', JSON.stringify(n)); } catch { /* private mode */ } return n; });
  const here = (n: any) => (n.end ? loc.pathname === n.to : loc.pathname === n.to || loc.pathname.startsWith(`${n.to}/`));
  const link = (n: any) => (
    <NavLink key={n.to} to={n.to} end={n.end} onClick={() => setQ('')}><Icon name={n.icon} />{n.label}{n.count && waitCount > 0 && <span className="count">{waitCount}</span>}{n.chat && unread > 0 && <span className="count">{unread}</span>}</NavLink>
  );
  const term = q.trim().toLowerCase();
  if (term) {
    const hits = nav.filter((n) => n.label.toLowerCase().includes(term) || NAV_GROUPS.find((g) => g.key === n.g)?.label.toLowerCase().includes(term));
    return (
      <nav className="nav">
        <input className="input nav-find" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a page" aria-label="Find a page" autoFocus
          onKeyDown={(e) => { if (e.key === 'Escape') setQ(''); if (e.key === 'Enter' && hits[0]) { (document.querySelector('.nav a') as HTMLElement | null)?.click(); } }} />
        {hits.length ? hits.map(link) : <div className="dim nav-empty">No page called that</div>}
      </nav>
    );
  }
  return (
    <nav className="nav">
      <input className="input nav-find" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a page" aria-label="Find a page" />
      {NAV_GROUPS.map((g) => {
        const items = nav.filter((n) => n.g === g.key);
        if (!items.length) return null;
        if (!g.label) return <div key={g.key} className="nav-group">{items.map(link)}</div>;
        const open = !closed.includes(g.key) || items.some(here);
        return (
          <div key={g.key} className="nav-group">
            <button type="button" className="nav-head" aria-expanded={open} onClick={() => toggle(g.key)}>
              <span>{g.label}</span><span className="nav-n">{items.length}</span><span className={`nav-caret ${open ? 'open' : ''}`} aria-hidden>›</span>
            </button>
            {open && items.map(link)}
          </div>
        );
      })}
    </nav>
  );
}

/** Phone and tablet tabs: the pages a shift reaches for most, picked from what this person can see. */
const TAB_PREF = ['/', '/register', '/waitlist', '/floor', '/orders', '/kitchen', '/pad'];
const TAB_LABEL = { '/': 'Home', '/register': 'Register', '/waitlist': 'Waitlist', '/floor': 'Floor', '/orders': 'Orders', '/kitchen': 'Kitchen', '/pad': 'Station' };
function pickTabs(nav: any[]) {
  return TAB_PREF.map((to) => nav.find((n) => n.to === to)).filter(Boolean).slice(0, 4);
}
function pageFor(nav: any[], path: string) {
  let best = null;
  for (const n of nav) {
    const hit = n.to === '/' ? path === '/' : path === n.to || path.startsWith(`${n.to}/`);
    if (hit && (!best || n.to.length > best.to.length)) best = n;
  }
  return best;
}

/** Bottom tab bar plus a More sheet that holds every other page, grouped the same way as the left rail. */
function PhoneNav({ nav, waitCount, unread, user, locs, onLock, title }) {
  const loc = useLocation();
  const [open, setOpen] = useState(false);
  const tabs = pickTabs(nav);
  const onTab = tabs.some((t) => (t.to === '/' ? loc.pathname === '/' : loc.pathname === t.to || loc.pathname.startsWith(`${t.to}/`)));
  useEffect(() => { setOpen(false); }, [loc.pathname]);
  useEffect(() => {
    if (!open) return undefined;
    const k = (e) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [open]);
  const badge = (n) => (n.count && waitCount > 0 ? waitCount : n.chat && unread > 0 ? unread : 0);
  return (
    <>
      <nav className="tabbar" aria-label="Main">
        {tabs.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.end}>
            <span className="tb-ico"><Icon name={n.icon} />{badge(n) > 0 && <span className="tb-badge">{badge(n)}</span>}</span>
            {TAB_LABEL[n.to] || n.label}
          </NavLink>
        ))}
        <button type="button" className={!onTab || open ? 'active' : ''} aria-expanded={open} aria-controls="more-sheet" onClick={() => setOpen((o) => !o)}>
          <span className="tb-ico"><Icon name="more" />{unread > 0 && !tabs.some((t) => t.chat) && <span className="tb-badge dot" />}</span>
          More
        </button>
      </nav>
      {open && <div className="sheet-scrim" onClick={() => setOpen(false)} aria-hidden />}
      <div id="more-sheet" className={`more-sheet ${open ? 'open' : ''}`} role="dialog" aria-modal="true" aria-label="All pages" hidden={!open}>
        <div className="sheet-grip" aria-hidden />
        <div className="sheet-head">
          <div className="avatar">{user.name[0]}</div>
          <div className="grow"><b>{user.name}</b><div className="dim" style={{ fontSize: 12, textTransform: 'capitalize' }}>{user.role} · {title}</div></div>
          <button type="button" className="btn sm ghost" onClick={() => setOpen(false)} aria-label="Close"><Icon name="x" size={18} /></button>
        </div>
        {locs?.locations.length > 1 && (
          <select className="input loc-switch" value={locs.current} onChange={(e) => switchLocation(e.target.value).catch(() => {})} aria-label="Switch location">
            {locs.locations.map((l) => <option key={l.slug} value={l.slug}>{l.name}</option>)}
          </select>
        )}
        {open && <SideNav nav={nav} waitCount={waitCount} unread={unread} />}
        <button className="btn block" onClick={() => { setOpen(false); onLock(); }}><Icon name="lock" size={17} />Lock terminal</button>
      </div>
    </>
  );
}

export default function CommandCenter() {
  const [phase, setPhase] = useState('loading'); // loading | setup | locked | open
  const [user, setUser] = useState(null);
  const [business, setBusiness] = useState(null);

  const loadBusiness = useCallback(() => api('/public/business').then((b) => { setBusiness(b); applyAccent(b.accent); }).catch(() => {}), []);

  const boot = useCallback(async () => {
    loadBusiness();
    const { needsSetup } = await api('/setup/status');
    if (needsSetup) return setPhase('setup');
    try { const { user: u } = await api('/auth/me'); setUser(u); setPhase('open'); } catch { setPhase('locked'); }
  }, [loadBusiness]);

  useEffect(() => { boot(); }, [boot]);
  useEffect(() => {
    const onLocked = () => { setUser(null); setPhase((p) => (p === 'open' ? 'locked' : p)); };
    window.addEventListener('bh:locked', onLocked);
    return () => window.removeEventListener('bh:locked', onLocked);
  }, []);

  const lock = useCallback(async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    setUser(null); setPhase('locked'); loadBusiness();
  }, [loadBusiness]);

  if (phase === 'loading') return <div className="lock"><Puck state="waiting" size={46} /></div>;
  if (phase === 'setup') return <Setup onDone={boot} />;
  if (phase === 'locked') return <Lock business={business} onUnlocked={(u) => { setUser(u); setPhase('open'); }} />;
  return <Shell user={user} business={business} onLock={lock} reloadBusiness={loadBusiness} />;
}

function Shell({ user, business, onLock, reloadBusiness }: { user?: any; business?: any; onLock?: any; reloadBusiness?: any; }) {
  const [vip, setVip] = useState(null); const [vipOpen, setVipOpen] = useState(null);
  const navTo = useNavigate(); const toastRef = useRef<any>(null);
  // Barcode scanners type fast and end with Enter: catch scans anywhere (not inside a text box).
  useEffect(() => {
    let buf = ''; let last = 0;
    const onKey = (e) => {
      if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || e.target.isContentEditable || e.ctrlKey || e.metaKey || e.altKey) return;
      const now = Date.now(); if (now - last > 60) buf = ''; last = now;
      if (e.key === 'Enter') {
        const code = buf; buf = ''; if (code.length < 6) return;
        e.preventDefault();
        api(`/staff/scan?code=${encodeURIComponent(code)}`).then((r) => {
          if (r.type === 'customer') setVipOpen(r.id);
          else if (r.type === 'gift') toastRef.current?.(`Gift card ${r.code}: ${money(r.balanceCents)} left${r.status !== 'active' ? ` (${r.status})` : ''}`, 'ok');
          else if (r.type === 'ingredient') navTo(`/count?code=${encodeURIComponent(code)}`);
          else if (r.type === 'ticket') navTo(`/ticketing?code=${encodeURIComponent(r.code)}`);
          else toastRef.current?.(`Scanned ${code}: not recognised`, 'err');
        }).catch(() => {});
      } else if (e.key.length === 1) buf += e.key;
    };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const toast = useToast(); toastRef.current = toast;
  const [socket, setSocket] = useState(null);
  const [online, setOnline] = useState(true);
  const [settings, setSettings] = useState(null);
  const [waitCount, setWaitCount] = useState(0);
  const [clock, setClock] = useState(() => new Date());
  const [locs, setLocs] = useState(null);
  const [queued, setQueued] = useState(() => pendingSales().length);
  const [netOk, setNetOk] = useState(() => navigator.onLine);
  useEffect(() => {
    registerSW();
    const upd = () => setQueued(pendingSales().length);
    const sync = async () => { const r = await syncQueue(api); upd(); if (r.sent) toast(`Sent ${r.sent} sale${r.sent === 1 ? '' : 's'} made while offline`, 'ok'); };
    const on = () => { setNetOk(true); sync(); }; const off = () => setNetOk(false);
    window.addEventListener('bh:queue', upd); window.addEventListener('online', on); window.addEventListener('offline', off);
    sync(); const t = setInterval(sync, 30000);
    return () => { window.removeEventListener('bh:queue', upd); window.removeEventListener('online', on); window.removeEventListener('offline', off); clearInterval(t); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (RANK[user.role] >= RANK.manager) api('/staff/locations').then(setLocs).catch(() => {}); }, [user.role]);
  const scrollRef = useRef<any>(null); const contentRef = useRef<any>(null);
  useLenis(scrollRef, contentRef);

  const loadSettings = useCallback(() => api('/staff/settings').then((s) => { setSettings(s); applyAccent(s.accent); }).catch(() => {}), []);
  const accountant = user.role === 'accountant';
  const loadCount = useCallback(() => (accountant ? Promise.resolve() : api('/staff/guests')).then((d) => setWaitCount(d.active.filter((g) => g.kind === 'table').length)).catch(() => {}), []);
  useEffect(() => { loadSettings(); loadCount(); }, [loadSettings, loadCount]);

  // realtime connection
  useEffect(() => {
    const s = connectStaff();
    s.on('connect', () => setOnline(true));
    s.on('disconnect', () => setOnline(false));
    s.on('connect_error', () => setOnline(false));
    s.on('force-lock', () => { toast('Your access changed. Enter your PIN again.', 'err'); onLock(); });
    s.on('guest:ack', ({ name }) => { playChime(); toast(`${name} is on the way`, 'ok'); });
    s.on('preorder:new', ({ name, count, updated }) => { playChime(); toast(`${name} ${updated ? 'changed their order' : `ordered ${count} item${count === 1 ? '' : 's'} ahead`}`, 'ok'); });
    s.on('preorder:fired', ({ number, table }) => toast(`Pre-order #${number} sent to make${table ? ` for ${table}` : ''}`, 'ok'));
    s.on('paid:phone', ({ number, totalCents }) => { playChime(); toast(`Order #${number} paid by phone, ${money(totalCents, settings?.currency || 'USD')}`, 'ok'); });
    s.on('online:new', ({ number, name, fulfillment, kind }) => { playChime(); toast(kind === 'kiosk' ? `New kiosk order #${number}` : fulfillment === 'paid' ? 'An online order was paid' : `New ${fulfillment === 'table' ? 'table' : fulfillment} order${number ? ` #${number}` : ''} from ${name}`, 'ok'); });
    s.on('pay:claim', ({ text }) => { playChime(); toast(text, 'ok'); });
    s.on('chat:new', ({ name, body }) => { playChime(); toast(`${name}: ${body}`, 'ok'); });
    s.on('booking:arrived', ({ name, time }) => { playChime(); toast(`${name} checked in for their ${time} booking`, 'ok'); });
    s.on('security', ({ type, ip, detail, customerId }) => { if (type === 'vip' && customerId) setVip({ detail, customerId }); if (type === 'curbside' || type === 'vip' || type === 'fire' || type === 'printer') { toast(detail, 'ok'); playChime?.(); } else if (type === 'bad_pin') toast(`Wrong PIN entered from ${ip}`, 'err'); else if (detail) toast(detail, 'err'); });
    s.on('settings', (st) => { setSettings((p) => ({ ...p, ...st })); applyAccent(st.accent); reloadBusiness(); });
    s.on('sync', ({ scope }) => { if (scope === 'guests') loadCount(); });
    setSocket(s);
    return () => { s.disconnect(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // auto-lock after inactivity
  const idleMin = Number(settings?.idle_lock_minutes || 5);
  useEffect(() => {
    let last = Date.now();
    const bump = () => { last = Date.now(); };
    const evts = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
    evts.forEach((e) => window.addEventListener(e, bump, { passive: true }));
    const t = setInterval(() => { if (Date.now() - last > idleMin * 60_000) onLock(); setClock(new Date()); }, 5000);
    return () => { evts.forEach((e) => window.removeEventListener(e, bump)); clearInterval(t); };
  }, [idleMin, onLock]);

  const unread = useUnreadChats(socket, accountant);
  const shellLoc = useLocation();
  const nav = accountant ? ACCOUNTANT_NAV : NAV.filter((n) => (!n.min || RANK[user.role] >= RANK[n.min]) && (!n.when || n.when(settings)));
  const can = (min) => RANK[user.role] >= RANK[min];
  const here = pageFor(nav, shellLoc.pathname);

  return (
    <Ctx.Provider value={{ user, socket, settings, can, reloadSettings: loadSettings }}>
      <div className="shell">
        <aside className="rail">
          <div className="brand"><Puck state={waitCount ? 'buzzed' : 'waiting'} size={34} /><div><b>{settings?.business_name || business?.name}</b><small>Command center</small></div></div>
          {locs?.locations.length > 1 && (
            <select className="input loc-switch" value={locs.current} onChange={(e) => switchLocation(e.target.value).catch((x) => toast(x.message, 'err'))} aria-label="Switch location">
              {locs.locations.map((l) => <option key={l.slug} value={l.slug}>{l.name}</option>)}
            </select>
          )}
          <SideNav nav={nav} waitCount={waitCount} unread={unread} />
          <div className="rail-foot">
            <div className="me"><div className="avatar">{user.name[0]}</div><div className="grow"><b style={{ fontSize: 14 }}>{user.name}</b><div className="dim" style={{ fontSize: 12, textTransform: 'capitalize' }}>{user.role}</div></div></div>
            <button className="btn block" onClick={onLock}><Icon name="lock" size={17} />Lock terminal</button>
          </div>
        </aside>
        <div className="main">
          <header className="topbar">
            <div className="top-title"><Puck state={waitCount ? 'buzzed' : 'waiting'} size={30} /><div><small>{settings?.business_name || business?.name}</small><b>{here?.label || 'Command center'}</b></div></div>
            <div className="grow" />
            {(!netOk || queued > 0) && <span className="chip amber" role="status">{!netOk ? 'Offline. Sales are saved on this device' : `${queued} offline sale${queued === 1 ? '' : 's'} waiting to send`}</span>}
            {socket && !accountant && <OnClockChip />}
            <span className={`live ${online ? '' : 'off'}`}><i />{online ? 'Live' : 'Reconnecting'}</span>
            <span className="clock">{clock.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
            <button className="btn sm tab-lock" onClick={onLock} aria-label="Lock terminal"><Icon name="lock" size={16} /></button>
          </header>
          <div className="scroller" ref={scrollRef}>
            <div className="content" ref={contentRef}>
              {settings && socket && !accountant && <PaymentClaims />}
              {settings && socket && !accountant && <TableCalls />}
              {settings && !accountant && <LicenseBanner />}
              {settings && socket && !accountant && <LogBanner />}
              {vip && <div className="vip-banner" role="status"><span className="chip violet">VIP</span><span className="grow">{vip.detail}</span><button className="btn sm primary" onClick={() => { setVipOpen(vip.customerId); setVip(null); }}>Open profile</button><button className="btn sm ghost" onClick={() => setVip(null)}>Dismiss</button></div>}
              {vipOpen && <VipCard id={vipOpen} onClose={() => setVipOpen(null)} />}
              {settings && socket && accountant && (
                <Routes>
                  <Route index element={<AccountantHome />} />
                  <Route path="reports" element={<Reports />} />
                  <Route path="sales-tax" element={<SalesTax />} />
                  <Route path="payroll" element={<Payroll />} />
                  <Route path="voids-comps" element={<VoidsComps />} />
                  <Route path="invoices" element={<AccountantInvoices />} />
                  <Route path="supplier-bills" element={<SupplierBills />} />
                  <Route path="recurring-bills" element={<RecurringBills />} />
                  <Route path="paid-outs" element={<PaidOuts />} />
                  <Route path="petty-cash" element={<PettyCash />} />
                  <Route path="deposits" element={<Deposits />} />
                  <Route path="cash-flow" element={<CashFlow />} />
                  <Route path="profit-loss" element={<ProfitLoss />} />
                  <Route path="report" element={<WeeklyReport />} />
                  <Route path="sent-emails" element={<SentEmails />} />
                  <Route path="close-months" element={<CloseMonths />} />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              )}
              {settings && socket && !accountant && (
                <Routes>
                  <Route index element={<Dashboard />} />
                  <Route path="waitlist" element={<Waitlist />} />
                  <Route path="floor" element={<Floor />} />
                  <Route path="bookings" element={<Bookings />} />
                  <Route path="kitchen" element={<Kitchen />} />
                  <Route path="pad" element={<OrderPad />} />
                  {can('manager') && <Route path="coaching" element={<Coaching />} />}
                  <Route path="cash" element={<Cash />} />
                  <Route path="shifts" element={<Shifts />} />
                  {can('manager') && <Route path="reports" element={<Reports />} />}
                  {can('manager') && <Route path="feedback" element={<FeedbackAdmin />} />}
                  {can('manager') && <Route path="locations" element={<Locations />} />}
                  {can('manager') && <Route path="inventory" element={<Inventory />} />}
                  {can('manager') && <Route path="giftcards" element={<GiftCards />} />}
                  {can('manager') && <Route path="marketing" element={<Marketing />} />}
                  {can('manager') && <Route path="tips" element={<Tips />} />}
                  {can('manager') && <Route path="insights" element={<Insights />} />}
                  {can('manager') && <Route path="purchasing" element={<Purchasing />} />}
                  {can('owner') && <Route path="payroll" element={<Payroll />} />}
                  <Route path="deliveries" element={<Deliveries />} />
                  <Route path="chats" element={<Chats />} />
                  <Route path="checklists" element={<Checklists />} />
                  <Route path="training" element={<Training />} />
                  <Route path="waste" element={<Waste />} />
                  <Route path="logbook" element={<LogBook />} />
                  <Route path="certificates" element={<Certificates />} />
                  <Route path="use-first" element={<UseFirst />} />
                  {can('manager') && <Route path="table-turns" element={<TableTurns />} />}
                  {can('manager') && <Route path="kitchen-speed" element={<KitchenSpeed />} />}
                  {can('owner') && <Route path="labor-areas" element={<LaborByArea />} />}
                  {can('manager') && <Route path="rooms" element={<Rooms />} />}
                  <Route path="allergens-chart" element={<AllergenChart />} />
                  <Route path="devices" element={<DevicesPage />} />
                  {can('owner') && <Route path="cash-flow" element={<CashFlow />} />}
                  {can('manager') && <Route path="profit-loss" element={<ProfitLoss />} />}
                  {can('manager') && <Route path="sales-tax" element={<SalesTax />} />}
                  {can('manager') && <Route path="delivery-zones" element={<DeliveryZones />} />}
                  {can('manager') && <Route path="count" element={<StockCount />} />}
                  {can('manager') && settings?.safe_log_enabled === '1' && <Route path="safe" element={<Safe />} />}
                  <Route path="equipment" element={<Equipment />} />
                  <Route path="office" element={<Office />} />
                  <Route path="counter" element={<Counter />} />
                  <Route path="lineup" element={<Lineup />} />
                  <Route path="sections" element={<Sections />} />
                  {can('manager') && <Route path="section-history" element={<SectionHistory />} />}
                  <Route path="checkbacks" element={<CheckBacks />} />
                  {can('manager') && <Route path="booking-waitlist" element={<BookingWishes />} />}
                  <Route path="house-accounts" element={<HouseAccounts />} />
                  {can('manager') && <Route path="paid-outs" element={<PaidOuts />} />}
                  {can('manager') && <Route path="petty-cash" element={<PettyCash />} />}
                  {can('manager') && <Route path="food-cost" element={<FoodCost />} />}
                  {can('manager') && <Route path="price-sim" element={<PriceSim />} />}
                  {can('owner') && <Route path="purchase-budget" element={<PurchaseBudget />} />}
                  {can('manager') && <Route path="recalls" element={<Recalls />} />}
                  {can('manager') && <Route path="time-off-bank" element={<TimeOffBank />} />}
                  <Route path="pest-log" element={<PestLog />} />
                  {can('manager') && <Route path="driver-cash" element={<DriverCash />} />}
                  {can('manager') && <Route path="comp-limits" element={<CompLimits />} />}
                  {can('manager') && <Route path="blackouts" element={<Blackouts />} />}
                  {can('owner') && <Route path="holiday-pay" element={<PremiumPay />} />}
                  {can('manager') && <Route path="spend-per-guest" element={<SpendPerGuest />} />}
                  {can('manager') && <Route path="app-prices" element={<AppPrices />} />}
                  <Route path="set-menus" element={<PrixFixe />} />
                  <Route path="theme-nights" element={<ThemeNights />} />
                  {can('manager') && <Route path="walkouts" element={<Walkouts />} />}
                  {can('manager') && <Route path="cash-drops" element={<CashDrops />} />}
                  <Route path="lost-sales" element={<LostSales />} />
                  {can('manager') && <Route path="pairings" element={<Pairings />} />}
                  {can('manager') && <Route path="check-fees" element={<CheckFees />} />}
                  {can('manager') && <Route path="drawer-counts" element={<DrawerCounts />} />}
                  {can('manager') && <Route path="fair-schedule" element={<FairSchedule />} />}
                  {can('owner') && <Route path="pay-rates" element={<PayRates />} />}
                  <Route path="hours-wanted" element={<HoursWanted />} />
                  <Route path="service-log" element={<ServiceLog />} />
                  {can('manager') && <Route path="no-shows" element={<NoShows />} />}
                  {can('manager') && <Route path="donations" element={<Donations />} />}
                  <Route path="substitutions" element={<Substitutions />} />
                  {can('manager') && <Route path="meters" element={<Meters />} />}
                  {can('manager') && <Route path="supplier-contracts" element={<SupplierContracts />} />}
                  {can('manager') && <Route path="watch-alerts" element={<WatchAlerts />} />}
                  {can('manager') && <Route path="price-desk" element={<PriceDesk />} />}
                  {can('manager') && <Route path="tip-adjustments" element={<TipAdjustments />} />}
                  {can('manager') && <Route path="merchandise" element={<Merchandise />} />}
                  {can('manager') && <Route path="recipe-history" element={<RecipeHistory />} />}
                  <Route path="line-cleaning" element={<LineCleaning />} />
                  <Route path="shadow-shifts" element={<ShadowShifts />} />
                  {can('manager') && <Route path="interview-scorecards" element={<InterviewKits />} />}
                  {can('manager') && <Route path="referral-bonuses" element={<ReferralBonuses />} />}
                  {can('owner') && <Route path="pay-advances" element={<PayAdvances />} />}
                  {can('manager') && <Route path="hiring" element={<Hiring />} />}
                  {can('manager') && <Route path="mystery-shopper" element={<MysteryShops />} />}
                  <Route path="shoutouts" element={<Shoutouts />} />
                  {can('manager') && <Route path="server-cashout" element={<ServerCashout />} />}
                  {can('manager') && <Route path="overtime-requests" element={<OvertimeRequests />} />}
                  {can('manager') && <Route path="employee-discount" element={<EmployeeDiscounts />} />}
                  {can('manager') && <Route path="catering-gear" element={<CaterGear />} />}
                  {can('manager') && <Route path="seasonal-menu" element={<MenuSeasons />} />}
                  {can('manager') && <Route path="new-dishes" element={<DishLaunches />} />}
                  {can('manager') && <Route path="health-inspections" element={<Inspections />} />}
                  {can('manager') && <Route path="dormant-gift-cards" element={<DormantGiftCards />} />}
                  {can('manager') && <Route path="attach-rate" element={<AttachRate />} />}
                  <Route path="supplier-prices" element={<Prices />} />
                  <Route path="menu-engineering" element={<MenuEngineeringPage />} />
                  <Route path="mileage" element={<Mileage />} />
                  <Route path="recipes" element={<Recipes />} />
                  <Route path="celebrations" element={<Celebrations />} />
                  <Route path="wait-accuracy" element={<WaitAccuracy />} />
                  <Route path="delivery-problems" element={<DeliveryProblems />} />
                  <Route path="breakage" element={<Breakage />} />
                  <Route path="linens" element={<Linens />} />
                  <Route path="chemicals" element={<Chemicals />} />
                  <Route path="fryer-oil" element={<FryerOil />} />
                  <Route path="break-compliance" element={<BreakCompliance />} />
                  <Route path="tastings" element={<Tastings />} />
                  <Route path="bar-inventory" element={<BarInventory />} />
                  <Route path="incidents" element={<Incidents />} />
                  <Route path="sidework" element={<SideworkPage />} />
                  <Route path="valet" element={<Valet />} />
                  <Route path="wine-cellar" element={<WineCellar />} />
                  <Route path="kegs" element={<Kegs />} />
                  <Route path="tanks" element={<Tanks />} />
                  <Route path="event-sheets" element={<EventSheets />} />
                  <Route path="manager-on-duty" element={<ManagerOnDuty />} />
                  <Route path="safety-gear" element={<SafetyGear />} />
                  {can('manager') && <Route path="inspector-binder" element={<InspectorBinder />} />}
                  <Route path="rounds" element={<RestroomRounds />} />
                  {can('manager') && <Route path="rest-gaps" element={<RestGaps />} />}
                  {can('manager') && <Route path="timesheets" element={<Timesheets />} />}
                  {can('manager') && <Route path="leavers" element={<Leavers />} />}
                  {can('manager') && <Route path="reviews" element={<Reviews />} />}
                  {can('manager') && <Route path="eighty-six" element={<EightySix />} />}
                  <Route path="open-shifts" element={<OpenShifts />} />
                  <Route path="handbook" element={<Handbook />} />
                  <Route path="cooling" element={<Cooling />} />
                  <Route path="guest-needs" element={<GuestNeeds />} />
                  {can('manager') && <Route path="staff-survey" element={<StaffSurvey />} />}
                  {can('owner') && <Route path="tip-credit" element={<TipCredit />} />}
                  {can('owner') && <Route path="recurring-bills" element={<RecurringBills />} />}
                  {can('manager') && <Route path="close-months" element={<CloseMonths />} />}
                  {can('manager') && <Route path="storage-map" element={<StorageMap />} />}
                  {can('manager') && <Route path="local-events" element={<LocalEvents />} />}
                  {can('manager') && <Route path="voids-comps" element={<VoidsComps />} />}
                  {can('manager') && <Route path="watch-reports" element={<WatchReports />} />}
                  {can('manager') && <Route path="delivery-apps" element={<DeliveryPayouts />} />}
                  {can('manager') && <Route path="minors" element={<Minors />} />}
                  {can('manager') && <Route path="standing-orders" element={<StandingOrders />} />}
                  {can('manager') && <Route path="tipouts" element={<TipOuts />} />}
                  {can('owner') && <Route path="supplier-bills" element={<SupplierBills />} />}
                  {can('owner') && <Route path="report" element={<WeeklyReport />} />}
                  <Route path="labels" element={<Labels />} />
                  {can('manager') && <Route path="deals" element={<Deals />} />}
                  {can('manager') && <Route path="goals" element={<Goals />} />}
                  <Route path="prep" element={<Prep />} />
                  {can('manager') && <Route path="ticketing" element={<Events />} />}
                  {can('owner') && <Route path="deposits" element={<Deposits />} />}
                  <Route path="my-shifts" element={<MyShifts />} />
                  {can('manager') && <Route path="performance" element={<Performance />} />}
                  {can('manager') && <Route path="memberships" element={<Memberships />} />}
                  {can('manager') && <Route path="catering" element={<Catering />} />}
                  {can('manager') && <Route path="catering-scale" element={<CateringScale />} />}
                  <Route path="register" element={<Register />} />
                  <Route path="orders" element={<Orders />} />
                  {can('manager') && <Route path="menu" element={<MenuAdmin />} />}
                  {can('manager') && <Route path="staff" element={<StaffAdmin />} />}
                  {can('manager') && <Route path="security" element={<Security />} />}
                  {can('manager') && <Route path="sent-emails" element={<SentEmails />} />}
                  {can('manager') && <Route path="settings" element={<SettingsAdmin />} />}
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              )}
            </div>
          </div>
        </div>
        <PhoneNav nav={nav} waitCount={waitCount} unread={unread} user={user} locs={locs} onLock={onLock} title={settings?.business_name || business?.name || 'BuzzHub'} />
      </div>
    </Ctx.Provider>
  );
}

export function PageHead({ title, sub, children }: { title?: any; sub?: any; children?: any; }) {
  return (
    <div className="row wrap pg-head" style={{ marginBottom: 20, alignItems: 'flex-end' }}>
      <div className="grow"><h1>{title}</h1>{sub && <div className="muted" style={{ marginTop: 4 }}>{sub}</div>}</div>
      {children}
    </div>
  );
}
