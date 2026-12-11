-- Bank account change log + payment hold.
--
-- REFERENCE ONLY. Created by hand on local and on live (separate databases),
-- not by a migration runner.
--
-- One row per change of an employee's salary account (account number or IFSC).
-- Last four digits only: this table must be readable without exposing a full
-- account number. The full number stays where it was, on hrms_employees.
--
-- The hold is derived, not stored: a change is "waiting" while approved_at is
-- NULL and NOW() < changed_at + BANK_CHANGE_WAIT_HOURS (default 48). See
-- src/modules/bank-account/bank-account.repository.ts.
-- No foreign keys, matching the other HRMS tables.

CREATE TABLE hrms_bank_changes (
  id             bigint       NOT NULL AUTO_INCREMENT,
  employee_id    bigint       NOT NULL,
  changed_by     bigint       NOT NULL COMMENT 'hrms_employees.id of the admin',
  changed_at     datetime     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  old_bank_name  varchar(128) NULL,
  new_bank_name  varchar(128) NULL,
  old_last4      char(4)      NULL,
  new_last4      char(4)      NULL,
  old_ifsc       varchar(20)  NULL,
  new_ifsc       varchar(20)  NULL,
  approved_by    bigint       NULL     COMMENT 'a different admin who approved early',
  approved_at    datetime     NULL,
  PRIMARY KEY (id),
  KEY idx_bank_changes_employee (employee_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
