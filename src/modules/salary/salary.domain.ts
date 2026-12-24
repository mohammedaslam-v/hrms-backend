/**
 * The first day a Not Marked working day costs pay. Employees started using the
 * HRMS portal on 5 Oct 2026; an empty day before that is missing data, not an
 * absence.
 */
export const NOT_MARKED_LOP_FROM = "2026-10-05";

/** A salary month that has been pushed, with what its slip was based on. */
export interface PaidMonth {
  /** YYYY-MM */
  month: string;
  lopDays: number;
  lopRate: number;
  /** Arrears (+) or recovery (−) that payout itself carried. */
  arrearsAmount: number;
}

/** The month before a YYYY-MM month, as YYYY-MM. */
export function previousMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/**
 * What the next salary owes for months already paid: positive is arrears (a
 * day given back), negative is recovery (a day taken back).
 *
 * Each paid month is re-measured with the LOP its days show now, at the rate it
 * was paid at, and everything earlier payouts already settled is subtracted. It
 * is a running balance rather than a list of corrections, so an admin changing
 * a day twice, or changing it and changing it back, can never pay or recover it
 * twice. A month with no live figure has nothing to settle.
 */
export function arrearsOwed(paid: PaidMonth[], liveLop: ReadonlyMap<string, number>): number {
  let owed = 0;
  let settled = 0;
  for (const p of paid) {
    const now = liveLop.get(p.month) ?? p.lopDays;
    owed += Math.round((p.lopDays - now) * p.lopRate);
    settled += p.arrearsAmount;
  }
  return Math.round(owed - settled);
}

export const COMPANY_CONFIG = {
  name: "Bambinos Learning Private Limited",
  address: "Koramangala, Bengaluru, Karnataka 560034",
  pan: "AAECB1234K",
  tan: "BLRB09876G",
  fy: "2026-27",
  ay: "2027-28",
  fyStart: "2026-04-01",
  fyEnd: "2027-03-31",
  // Company policy: PF on Basic up to ₹25,000 — above the ₹15,000 statutory
  // wage ceiling, so employees and the company both contribute more.
  pfCeiling: 25000,
  pfRate: 0.12,
  // The pension (EPS) slice stays on the statutory ₹15,000 regardless of the
  // PF cap above: EPS is capped by law, not by company choice.
  epsCeiling: 15000,
  epsRate: 0.0833,
  stdDeduction: 75000,
  // Contractors: a flat TDS on everything paid (retainer, arrears, incentive,
  // bonus) — no PF, PT, gratuity, slabs or standard deduction. HR set 1%
  // (u/s 194C) on 16 Dec 2026; it was 10% before. Payslip, payroll, My tax
  // and the Company TDS register all read this one figure.
  contractorTdsRate: 0.01,
  // PAN inoperative (not linked with Aadhaar) or not on record: HR decided
  // 23 Dec 2026 — contractors 20% instead of 1%; salaried employees the higher
  // of their normal TDS and 20%. HR marks each PAN Operative/Inoperative.
  inoperativePanTdsRate: 0.2,
  rebateCap: 1200000,
  rebateMax: 60000,
  cess: 0.04,
  slabs: [
    [400000, 0],
    [800000, 0.05],
    [1200000, 0.10],
    [1600000, 0.15],
    [2000000, 0.20],
    [2400000, 0.25],
    [Infinity, 0.30],
  ] as [number, number][],
};

const MONTH_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
];

export function monthLabel(mKey: string): string {
  const parts = mKey.split("-");
  if (parts.length < 2) return mKey;
  const m = Number(parts[1]);
  return `${MONTH_NAMES[m - 1] || ""} ${parts[0]}`;
}

export function fyMonths(uptoMonthKey?: string): string[] {
  const out: string[] = [];
  let y = 2026;
  let m = 4;
  for (let i = 0; i < 12; i++) {
    const k = `${y}-${String(m).padStart(2, "0")}`;
    out.push(k);
    if (uptoMonthKey && k === uptoMonthKey) break;
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

/**
 * The salary rules, as HR pays them (matched to HR's own Nov 2026 payslips,
 * 16 Dec 2026):
 *
 *   Basic              40% of CTC
 *   HRA                40% of Basic
 *   Employer PF        12% of Basic, on a PF wage capped at ₹25,000/month —
 *                      part of the CTC
 *   Other allowance    the balance: CTC − Basic − HRA − Employer PF
 *   Gratuity           not part of the CTC
 *   Employee PF        12% of Basic, same cap
 *   Net                Basic + HRA + Other − Employee PF − Professional Tax − TDS
 *
 * Example: CTC ₹7,45,200 → ₹62,100 a month → Basic 24,840 · HRA 9,936 ·
 * Employer PF 2,981 · Other 24,343 · Gross 59,119 · Net 55,938 (after PF and
 * ₹200 PT).
 *
 * Until 16 Dec 2026 Bconnect used Basic = 40% of Gross, HRA = 50% of Basic and
 * a 4.81% gratuity inside the CTC; that never matched what HR paid.
 */
export const SALARY_RULES = {
  basicPctOfCtc: 0.40,
  hraPctOfBasic: 0.40,
  pfRate: 0.12,
  /** Gratuity is not carved out of the CTC. */
  gratuityPctOfBasic: 0,
} as const;

/** Gross (Basic + HRA + Other) for a given CTC over the same period: CTC less employer PF. */
export function grossFromCtc(ctc: number, pfWageCeiling: number): number {
  const basic = Math.round(ctc * SALARY_RULES.basicPctOfCtc);
  return Math.round(ctc) - Math.round(Math.min(basic, pfWageCeiling) * SALARY_RULES.pfRate);
}

/**
 * One period's split. Every component is rounded, and Other allowance takes
 * whatever is left, so the parts always add back to the CTC to the rupee.
 */
function split(ctc: number, pfWageCeiling: number) {
  const r = SALARY_RULES;
  const basic = Math.round(ctc * r.basicPctOfCtc);
  const hra = Math.round(basic * r.hraPctOfBasic);
  const pfWage = Math.min(basic, pfWageCeiling);
  const pf = Math.round(pfWage * r.pfRate);
  const gratuity = Math.round(basic * r.gratuityPctOfBasic);
  const gross = Math.round(ctc) - pf - gratuity;
  const special = Math.max(0, gross - basic - hra);
  return { basic, hra, special, gross, pf, pfWage, gratuity };
}

export function structure(ctc: number) {
  const annualCtc = Math.max(0, Math.round(ctc || 0));
  const ceilingM = COMPANY_CONFIG.pfCeiling;

  // The month and the year are each split from their own CTC rather than one
  // being the other times twelve, so a CTC that does not divide by 12 still
  // balances exactly in both views.
  const m = split(annualCtc / 12, ceilingM);
  const a = split(annualCtc, ceilingM * 12);

  // EPS is the pension slice carved out of the employer's PF; the rest is EPF.
  const epsM = Math.min(
    Math.round(Math.min(m.pfWage, COMPANY_CONFIG.epsCeiling) * COMPANY_CONFIG.epsRate),
    1250,
  );

  return {
    ctc: annualCtc,
    basicA: a.basic,
    basicM: m.basic,
    hraA: a.hra,
    hraM: m.hra,
    pfWage: m.pfWage,
    eePfA: a.pf,
    eePfM: m.pf,
    erPfA: a.pf,
    erPfM: m.pf,
    epsM,
    erEpfM: m.pf - epsM,
    gratA: a.gratuity,
    gratM: m.gratuity,
    specialA: a.special,
    specialM: m.special,
    grossA: a.gross,
    grossM: m.gross,
  };
}

/**
 * Monthly components HR typed in at onboarding, when they chose to override the
 * formula. Every field is present or none is — a half-saved set would have no
 * defensible meaning, so the repository maps it to null unless Basic is set.
 */
export interface SalaryComponents {
  basicM: number;
  hraM: number;
  specialM: number;
  employerPfM: number;
  gratuityM: number;
  employeePfM: number;
  /** Null means "as applicable" — derive from the work state as usual. */
  professionalTaxM: number | null;
}

/**
 * The same shape as structure(), built from saved components instead of the
 * formula. Annual figures are the monthly ones times twelve: once HR has fixed
 * the month, that is the number that is paid twelve times.
 */
export function structureFromComponents(ctc: number, c: SalaryComponents) {
  const grossM = c.basicM + c.hraM + c.specialM;
  const pfWage = Math.min(c.basicM, COMPANY_CONFIG.pfCeiling);
  const epsM = Math.min(
    Math.round(Math.min(pfWage, COMPANY_CONFIG.epsCeiling) * COMPANY_CONFIG.epsRate),
    1250,
    c.employerPfM,
  );
  return {
    ctc: Math.max(0, Math.round(ctc || 0)),
    basicA: c.basicM * 12,
    basicM: c.basicM,
    hraA: c.hraM * 12,
    hraM: c.hraM,
    pfWage,
    eePfA: c.employeePfM * 12,
    eePfM: c.employeePfM,
    erPfA: c.employerPfM * 12,
    erPfM: c.employerPfM,
    epsM,
    erEpfM: c.employerPfM - epsM,
    gratA: c.gratuityM * 12,
    gratM: c.gratuityM,
    specialA: c.specialM * 12,
    specialM: c.specialM,
    grossA: grossM * 12,
    grossM,
  };
}

/**
 * What every payslip, register and report should call. Saved components win;
 * without them the formula applies, so employees onboarded before components
 * were stored carry on exactly as before.
 */
export function payStructure(ctc: number, components?: SalaryComponents | null) {
  return components ? structureFromComponents(ctc, components) : structure(ctc);
}

/** Professional tax: HR's figure if they set one, otherwise the state slab. */
export function ptOf(
  components: SalaryComponents | null | undefined,
  state: string,
  grossM: number,
  mKey?: string,
): number {
  return components?.professionalTaxM != null ? components.professionalTaxM : ptFor(state, grossM, mKey);
}

export function ptFor(state: string, gross: number, mKey?: string): number {
  const isFeb = mKey && mKey.slice(5) === "02";
  switch ((state || "").toLowerCase()) {
    case "karnataka":
      return gross >= 25000 ? 200 : 0;
    case "maharashtra":
      return gross <= 7500 ? 0 : gross <= 10000 ? 175 : (isFeb ? 300 : 200);
    case "telangana":
      return gross < 15000 ? 0 : gross <= 20000 ? 150 : 200;
    case "tamil nadu":
      return gross <= 7500 ? 0 : gross <= 12500 ? 125 : 208;
    case "delhi":
      return 0;
    default:
      return gross >= 25000 ? 200 : 0;
  }
}

export function computeTax(grossSalaryAnnual: number) {
  const taxable = Math.max(0, grossSalaryAnnual - COMPANY_CONFIG.stdDeduction);
  let prev = 0;
  let tax = 0;

  for (const [cap, rate] of COMPANY_CONFIG.slabs) {
    if (taxable <= prev) break;
    const amt = Math.min(taxable, cap) - prev;
    tax += amt * rate;
    prev = cap;
    if (taxable <= cap) break;
  }

  let rebate = 0;
  let marginalRelief = 0;
  if (taxable <= COMPANY_CONFIG.rebateCap) {
    rebate = Math.min(tax, COMPANY_CONFIG.rebateMax);
  } else {
    const excess = taxable - COMPANY_CONFIG.rebateCap;
    if (tax > excess) marginalRelief = tax - excess;
  }

  const afterRebate = Math.max(0, tax - rebate - marginalRelief);
  const cess = afterRebate * COMPANY_CONFIG.cess;
  const total = Math.round(afterRebate + cess);
  const monthly = Math.round(total / 12);

  return { total, monthly, taxable };
}

export function words(n: number): string {
  n = Math.round(n || 0);
  if (n === 0) return "Zero rupees only";
  if (n < 0) return "Negative " + words(-n);

  const a = [
    "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
    "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
    "Seventeen", "Eighteen", "Nineteen"
  ];
  const b = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

  const two = (x: number) => (x < 20 ? a[x] : b[Math.floor(x / 10)] + (x % 10 ? " " + a[x % 10] : ""));
  const three = (x: number) => (x > 99 ? a[Math.floor(x / 100)] + " Hundred" + (x % 100 ? " " + two(x % 100) : "") : two(x));

  let s = "";
  const cr = Math.floor(n / 10000000);
  n %= 10000000;
  const lk = Math.floor(n / 100000);
  n %= 100000;
  const th = Math.floor(n / 1000);
  n %= 1000;

  if (cr) s += three(cr) + " Crore ";
  if (lk) s += three(lk) + " Lakh ";
  if (th) s += three(th) + " Thousand ";
  if (n) s += three(n);

  return s.trim() + " rupees only";
}


// ───────────────────────────── PAN status ─────────────────────────────

/** What HR has marked after checking the Income Tax portal; null = not checked yet. */
export type PanStatus = 'operative' | 'inoperative';

/** Why someone pays the higher TDS rate, or null when they do not. */
export type HigherTdsReason = 'inoperative' | 'missing';

/** A PAN in the right shape: 5 letters, 4 digits, 1 letter. */
export const isValidPan = (pan: string | null | undefined): boolean =>
  /^[A-Z]{5}[0-9]{4}[A-Z]$/.test((pan ?? '').trim().toUpperCase());

/**
 * Whether the higher TDS rate applies. The law treats "no PAN" and "PAN
 * inoperative" alike, so a missing PAN applies it without HR marking anything;
 * a PAN nobody has checked yet keeps the normal rate.
 */
export function higherTdsReason(pan: string | null | undefined, status: PanStatus | null | undefined): HigherTdsReason | null {
  if (!isValidPan(pan)) return 'missing';
  return status === 'inoperative' ? 'inoperative' : null;
}

/** Reads a stored pan_status value; anything else is "not checked". */
export const readPanStatus = (value: unknown): PanStatus | null =>
  value === 'operative' || value === 'inoperative' ? value : null;

/**
 * The PAN on record, as SQL: HRMS's own column, else the legacy admins row —
 * the order the profile shows it in. Needs `hrms_employees e` and `admins a`
 * (LEFT JOIN admins a ON a.id = e.admin_id AND a.deleted_at IS NULL).
 */
export const PAN_SQL = `COALESCE(NULLIF(TRIM(e.pan), ''), NULLIF(TRIM(a.pan), ''))`;
