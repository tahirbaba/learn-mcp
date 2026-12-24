-- 0013: sales reports as MCP tasks (step 14).
-- generate_sales_report can cover more than one year (year .. to_year). A report longer
-- than a year waits for the user to confirm its size first ('awaiting_confirmation', the
-- task's input_required), and a task can be cancelled ('cancelled'). pages_done and
-- pages_total let tasks/get report real progress, page by page.
--
-- It only ADDS nullable or defaulted columns and widens the status check, so steps 12 and
-- 13, which share this branch, keep working unchanged: they never write the new values.

ALTER TABLE sales_reports
  ADD COLUMN to_year     integer CHECK (to_year BETWEEN 2000 AND 2100),
  ADD COLUMN order_count integer,
  ADD COLUMN pages_done  integer NOT NULL DEFAULT 0,
  ADD COLUMN pages_total integer;

ALTER TABLE sales_reports DROP CONSTRAINT IF EXISTS sales_reports_status_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('running', 'awaiting_confirmation', 'awaiting_approval', 'published',
                    'refused', 'expired', 'failed', 'cancelled'));
