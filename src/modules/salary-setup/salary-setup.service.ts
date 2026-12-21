import { ApiError } from '../../utils/api-error';
import type { IClock } from '../../shared/clock';
import type { IAuthService } from '../auth/auth.service.interface';
import { compensationOn } from '../compensation/compensation.domain';
import type { CompensationRecord } from '../compensation/compensation.model';
import type { ICompensationService } from '../compensation/compensation.service.interface';
import { cleanSalaryInput } from './salary-setup.domain';
import {
  MAX_ROWS_PER_SAVE,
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
}

/** The revision with the latest effective date, started or not. */
function newest(history: CompensationRecord[] | undefined): CompensationRecord | null {
  if (!history || history.length === 0) return null;
  return history.reduce((a, b) => (b.effectiveFrom > a.effectiveFrom ? b : a));
}
