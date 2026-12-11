-- Payroll tables: runs, saved slips, adjustments.
--
-- REFERENCE ONLY. These are created by hand on local (bambinos_updated) and on
-- live (a separate database), not by a migration runner. Kept here so the code
-- and the schema can be read side by side.
--
-- Every amount lives in payload_enc / totals_enc: AES-256-GCM via
-- src/shared/field-cipher.ts, key COMPENSATION_ENC_KEY, format v1:<iv>:<tag>:<data>.
-- Cipher contexts (AAD) and payload shapes: src/modules/payroll/payroll.domain.ts.
-- No foreign keys, matching the other HRMS tables.

CREATE TABLE hrms_payroll_runs (
  id                 bigint      NOT NULL AUTO_INCREMENT,
  pay_month          char(7)     NOT NULL COMMENT 'YYYY-MM',
  status             varchar(20) NOT NULL DEFAULT 'open' COMMENT 'open | closed',
  employee_count     int         NOT NULL DEFAULT 0,
  totals_enc         text        NULL     COMMENT 'AES-GCM: gross, net, pf, pt, tds, incentives',
  last_refreshed_at  datetime    NULL,
  last_refreshed_by  bigint      NULL,
  closed_at          datetime    NULL,
  closed_by          bigint      NULL,
  created_at         datetime    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         datetime    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_payroll_runs_month (pay_month)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE hrms_payroll_slips (
  id              bigint       NOT NULL AUTO_INCREMENT,
  payroll_run_id  bigint       NOT NULL,
  employee_id     bigint       NOT NULL,
  pay_month       char(7)      NOT NULL COMMENT 'YYYY-MM',
  status          varchar(20)  NOT NULL DEFAULT 'draft'
                  COMMENT 'draft | processing | paid | failed | on_hold',
  is_contractor   tinyint(1)   NOT NULL DEFAULT 0,
  month_days      tinyint      NOT NULL,
  payable_days    decimal(4,1) NOT NULL,
  lop_days        decimal(4,1) NOT NULL DEFAULT 0,
  lop_overridden  tinyint(1)   NOT NULL DEFAULT 0,
  payload_enc     text         NOT NULL COMMENT 'AES-GCM: every amount on the slip',
  payout_id       bigint       NULL     COMMENT 'hrms_payouts.id that paid this slip',
  computed_at     datetime     NOT NULL,
  computed_by     bigint       NULL,
  paid_at         datetime     NULL,
  created_at      datetime     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      datetime     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_payroll_slips_emp_month (employee_id, pay_month),
  KEY idx_payroll_slips_run (payroll_run_id),
  KEY idx_payroll_slips_month_status (pay_month, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE hrms_payroll_adjustments (
  id           bigint      NOT NULL AUTO_INCREMENT,
  employee_id  bigint      NOT NULL,
  pay_month    char(7)     NOT NULL COMMENT 'YYYY-MM',
  kind         varchar(30) NOT NULL
               COMMENT 'incentive | bonus | other_earning | other_deduction | lop_override',
  payload_enc  text        NOT NULL COMMENT 'AES-GCM: amount, label, note (or lopDays, reason)',
  created_by   bigint      NOT NULL,
  created_at   datetime    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by   bigint      NULL,
  updated_at   datetime    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_by   bigint      NULL,
  deleted_at   datetime    NULL     COMMENT 'soft delete, kept for the audit trail',
  PRIMARY KEY (id),
  KEY idx_payroll_adj_emp_month (employee_id, pay_month),
  KEY idx_payroll_adj_month (pay_month)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
