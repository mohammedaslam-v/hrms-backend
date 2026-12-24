import { ApiError } from '../../utils/api-error';
import type { IClock } from '../../shared/clock';
import type { IAuthService } from '../auth/auth.service.interface';
import { compensationOn } from '../compensation/compensation.domain';
import type { CompensationRecord } from '../compensation/compensation.model';
import type { ICompensationService } from '../compensation/compensation.service.interface';
import { appraisalMonthRange, buildTimeline, cleanAppraisalInput, cleanSalaryInput } from './salary-setup.domain';
import {
  MAX_ROWS_PER_SAVE,
  type AppraisalEmployeeRow,
  type AppraisalInput,
  type AppraisalsView,
  type PanStatusInput,
  type PanStatusView,
  type SalarySetupEmployee,
  type SalarySetupInput,
  type SalarySetupResult,
  type SalarySetupRow,
  type SalarySetupView,
} from './salary-setup.model';
import type { ISalarySetupRepository } from './salary-setup.repository.interface';
import type { ISalarySetupService } from './salary-setup.service.interface';

/**
 * The bulk salary screen. Writes go through the compensation service — the
 * same store, encryption and audit line as the salary popup on My page — so
 * this adds a faster way in, not a second copy of the rules.
 */
export class SalarySetupService implements ISalarySetupService {
  constructor(
    private readonly repository: ISalarySetupRepository,
    private readonly compensationService: ICompensationService,
    private readonly authService: IAuthService,
    private readonly clock: IClock,
  ) {}

  private async assertAdmin(viewerId: number): Promise<void> {
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    if (!viewer.tiers.includes('admin')) {
      throw ApiError.forbidden('Only administrators can set salaries.');
    }
  }

  async list(viewerId: number): Promise<SalarySetupView> {
    await this.assertAdmin(viewerId);
    const today = await this.clock.today();
    const employees = await this.repository.findCurrentEmployees(today);
    const histories = await this.compensationService.getHistoryForMany(employees.map((e) => e.employeeId));

    const rows: SalarySetupRow[] = employees.map((e) => {
      const latest = newest(histories.get(e.employeeId));
      return {
        ...e,
        current: latest
          ? {
              startsLater: latest.effectiveFrom > today,
              effectiveFrom: latest.effectiveFrom,
              ctc: latest.ctc,
              variablePay: latest.variablePay,
              bonus: latest.bonus,
              revisionNote: latest.revisionNote,
              components: latest.components ?? null,
              isPlaceholder: Boolean(latest.isPlaceholder),
            }
          : null,
      };
    });

    return { rows, viewerId, today };
  }

  async save(viewerId: number, rawRows: unknown): Promise<SalarySetupResult[]> {
    await this.assertAdmin(viewerId);
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      throw ApiError.badRequest('Nothing to save — select at least one row.');
    }
    if (rawRows.length > MAX_ROWS_PER_SAVE) {
      throw ApiError.badRequest(`At most ${MAX_ROWS_PER_SAVE} rows can be saved at once.`);
    }

    const today = await this.clock.today();
    const employees = new Map((await this.repository.findCurrentEmployees(today)).map((e) => [e.employeeId, e]));
    const ids = rawRows
      .map((r) => Number((r as Partial<SalarySetupInput> | null)?.employeeId))
      .filter((id) => Number.isInteger(id) && id > 0);
    const histories = await this.compensationService.getHistoryForMany([...new Set(ids)]);

    const results: SalarySetupResult[] = [];
    const seen = new Set<number>();

    // One at a time, in order: a revision is a single upsert, and a failure
    // must be reported against its own row rather than abort the rest.
    for (const raw of rawRows) {
      const cleaned = cleanSalaryInput(raw as Partial<SalarySetupInput>, today);
      const employeeId = Number((raw as Partial<SalarySetupInput> | null)?.employeeId) || 0;
      if (!cleaned.ok) {
        results.push({ employeeId, ok: false, error: cleaned.error });
        continue;
      }
      const input = cleaned.value;

      if (seen.has(input.employeeId)) {
        results.push({ employeeId, ok: false, error: 'This employee appears twice in one save.' });
        continue;
      }
      seen.add(input.employeeId);

      if (!employees.has(input.employeeId)) {
        results.push({ employeeId, ok: false, error: 'Employee not found, or has left.' });
        continue;
      }
      // Same rule as the My page popup: another admin sets an admin's pay.
      if (input.employeeId === viewerId) {
        results.push({ employeeId, ok: false, error: 'You cannot set your own salary — ask another admin.' });
        continue;
      }

      // ESOPs are not on this screen; carry over whatever applied on that date.
      const history = histories.get(input.employeeId) ?? [];
      const basis = compensationOn(history, input.effectiveFrom) ?? newest(history);

      try {
        await this.compensationService.recordRevision(
          {
            employeeId: input.employeeId,
            effectiveFrom: input.effectiveFrom,
            ctc: input.ctc,
            variablePay: input.variablePay,
            bonus: input.bonus,
            esopUnits: basis?.esopUnits ?? 0,
            esopVestedPct: basis?.esopVestedPct ?? 0,
            revisionNote: input.revisionNote,
            // A contractor is paid CTC ÷ 12 with no Basic/HRA/PF split, so no
            // split is stored even if one is sent — it would show PF that is never cut.
            components: employees.get(input.employeeId)!.isContractor ? null : input.components,
            isPlaceholder: false,
          },
          viewerId,
        );
        results.push({ employeeId, ok: true });
      } catch (err) {
        const message = err instanceof ApiError ? err.message : 'Could not save this row — try again.';
        results.push({ employeeId, ok: false, error: message });
      }
    }

    return results;
  }

  // ───────────────────────────── appraisals ─────────────────────────────

  async listAppraisals(viewerId: number): Promise<AppraisalsView> {
    await this.assertAdmin(viewerId);
    const today = await this.clock.today();
    const employees = await this.repository.findCurrentEmployees(today);
    const histories = await this.compensationService.getHistoryForMany(employees.map((e) => e.employeeId));
    const nameOf = namesOf(employees);

    return {
      rows: employees.map((e) => appraisalRow(e, histories.get(e.employeeId) ?? [], today, nameOf)),
      viewerId,
      today,
      ...appraisalMonthRange(today),
    };
  }

  async saveAppraisal(viewerId: number, raw: unknown): Promise<AppraisalEmployeeRow> {
    await this.assertAdmin(viewerId);
    const today = await this.clock.today();
    const cleaned = cleanAppraisalInput(raw as Partial<AppraisalInput>, today);
    if (!cleaned.ok) throw ApiError.badRequest(cleaned.error);
    const input = cleaned.value;

    if (input.employeeId === viewerId) {
      throw ApiError.forbidden('You cannot enter your own appraisal — ask another admin.');
    }
    const employees = await this.repository.findCurrentEmployees(today);
    const employee = employees.find((e) => e.employeeId === input.employeeId);
    if (!employee) throw ApiError.notFound('Employee not found, or has left.');

    const history = (await this.compensationService.getHistoryForMany([input.employeeId])).get(input.employeeId) ?? [];
    // What they were on before this appraisal: the latest real pay dated before
    // it (re-saving the same month replaces that month's appraisal, so it is
    // never its own "before").
    const before = history
      .filter((r) => r.effectiveFrom < input.effectiveFrom && !r.isPlaceholder)
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
    if (!before) {
      throw ApiError.badRequest(
        'This person has no salary on record before that month. Set their salary on the Salary setup tab first.',
      );
    }
    if (before.ctc === input.newCtc) {
      throw ApiError.badRequest('The new CTC is the same as their current CTC.');
    }

    await this.compensationService.recordRevision(
      {
        employeeId: input.employeeId,
        effectiveFrom: input.effectiveFrom,
        ctc: input.newCtc,
        // Variable pay, bonus and ESOPs carry over; the monthly split follows the
        // formula on the new CTC (a hand-set split was for the old figure).
        variablePay: before.variablePay,
        bonus: before.bonus,
        esopUnits: before.esopUnits,
        esopVestedPct: before.esopVestedPct,
        revisionNote: input.note,
        components: null,
        isPlaceholder: false,
        revisionKind: 'appraisal',
      },
      viewerId,
    );

    const updated = (await this.compensationService.getHistoryForMany([input.employeeId])).get(input.employeeId) ?? [];
    return appraisalRow(employee, updated, today, namesOf(employees));
  }

  // ───────────────────────────── PAN status ─────────────────────────────

  async listPanStatuses(viewerId: number, employeeId?: number): Promise<PanStatusView> {
    await this.assertAdmin(viewerId);
    const id = employeeId && Number.isInteger(employeeId) && employeeId > 0 ? employeeId : undefined;
    const rows = await this.repository.findPanStatuses(await this.clock.today(), id);
    if (id && rows.length === 0) throw ApiError.notFound('Employee not found.');
    return { rows, viewerId };
  }

  async savePanStatuses(viewerId: number, rawRows: unknown): Promise<SalarySetupResult[]> {
    await this.assertAdmin(viewerId);
    if (!Array.isArray(rawRows) || rawRows.length === 0) throw ApiError.badRequest('Nothing to save.');
    if (rawRows.length > MAX_ROWS_PER_SAVE) {
      throw ApiError.badRequest(`At most ${MAX_ROWS_PER_SAVE} rows can be saved at once.`);
    }

    const today = await this.clock.today();
    const known = new Set((await this.repository.findPanStatuses(today)).map((r) => r.employeeId));
    const results: SalarySetupResult[] = [];
    const seen = new Set<number>();

    for (const raw of rawRows) {
      const row = (raw ?? {}) as Partial<PanStatusInput>;
      const employeeId = Number(row.employeeId) || 0;
      const status = row.status ?? null;
      if (!Number.isInteger(employeeId) || employeeId <= 0) {
        results.push({ employeeId, ok: false, error: 'Employee is missing.' });
        continue;
      }
      if (status !== null && status !== 'operative' && status !== 'inoperative') {
        results.push({ employeeId, ok: false, error: 'Status must be Operative, Inoperative or Not checked.' });
        continue;
      }
      if (seen.has(employeeId)) {
        results.push({ employeeId, ok: false, error: 'This employee appears twice in one save.' });
        continue;
      }
      seen.add(employeeId);
      // It decides their own TDS, so — as with pay — another admin marks it.
      if (employeeId === viewerId) {
        results.push({ employeeId, ok: false, error: 'You cannot mark your own PAN status — ask another admin.' });
        continue;
      }
      // A leaver's profile may still be corrected, so look them up if not current.
      if (!known.has(employeeId) && (await this.repository.findPanStatuses(today, employeeId)).length === 0) {
        results.push({ employeeId, ok: false, error: 'Employee not found.' });
        continue;
      }
      try {
        await this.repository.setPanStatus(employeeId, status, viewerId);
        results.push({ employeeId, ok: true });
      } catch {
        results.push({ employeeId, ok: false, error: 'Could not save this row — try again.' });
      }
    }
    return results;
  }
}

const namesOf = (employees: SalarySetupEmployee[]) => {
  const names = new Map(employees.map((e) => [e.employeeId, e.fullName]));
  return (id: number) => names.get(id) ?? null;
};

function appraisalRow(
  employee: SalarySetupEmployee,
  history: CompensationRecord[],
  today: string,
  nameOf: (id: number) => string | null,
): AppraisalEmployeeRow {
  const timeline = buildTimeline(history, today, nameOf);
  const current = compensationOn(history, today);
  const appraisals = timeline.filter((t) => t.kind === 'appraisal');
  const started = appraisals.filter((t) => !t.startsLater);
  // Newest first, so the last future entry is the nearest one ahead.
  const ahead = appraisals.filter((t) => t.startsLater);
  const last = started[0] ?? null;
  const next = ahead[ahead.length - 1] ?? null;
  return {
    ...employee,
    currentCtc: current && !current.isPlaceholder ? current.ctc : null,
    currentSince: current && !current.isPlaceholder ? current.effectiveFrom : null,
    lastAppraisal: last ? { effectiveFrom: last.effectiveFrom, increasePct: last.increasePct } : null,
    upcomingAppraisal: next ? { effectiveFrom: next.effectiveFrom, increasePct: next.increasePct } : null,
    appraisalCount: started.length,
    timeline,
  };
}

/** The revision with the latest effective date, started or not. */
function newest(history: CompensationRecord[] | undefined): CompensationRecord | null {
  if (!history || history.length === 0) return null;
  return history.reduce((a, b) => (b.effectiveFrom > a.effectiveFrom ? b : a));
}
