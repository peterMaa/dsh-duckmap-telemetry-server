-- ============================================================================
-- dsh-duckmap Partition Maintenance Procedures & Reference Scripts (MySQL 8.0+)
-- ============================================================================
-- Purpose:
--   1. Pre-create future monthly partitions on telemetry_events (>= 3 months
--      ahead) via REORGANIZE PARTITION p_max so +5min clock skew across
--      month-end NEVER falls into p_max.
--   2. Drop expired monthly partitions on telemetry_events older than retention
--      window (default 6 months / ~180 days) in O(1) metadata time via
--      DROP PARTITION (zero Undo bloat, zero long transaction locks).
--   3. Pre-create future quarterly partitions on telemetry_user_daily_active
--      (>= 4 quarters ahead) and drop expired partitions older than retention
--      window (default 8 quarters / 24 months).
--   4. Guard execution with MySQL advisory lock GET_LOCK('telemetry_partition_job', 0)
--      so multi-replica deployments never race on DDL.
--
-- Usage:
--   Mode A (Recommended): Invoked by server job `partition-maintainer.ts` daily
--                         at UTC 00:05:
--       CALL sp_run_all_partition_maintenance(3, 6, 4, 8);
--   Mode B (DB-native):   Uncomment the CREATE EVENT block at the bottom if
--                         event_scheduler = ON and app job is disabled.
-- ============================================================================

USE dsh_duckmap_telemetry;

DROP PROCEDURE IF EXISTS sp_maintain_telemetry_events_partitions;
DROP PROCEDURE IF EXISTS sp_maintain_daily_active_partitions;
DROP PROCEDURE IF EXISTS sp_run_all_partition_maintenance;

DELIMITER $$

-- ----------------------------------------------------------------------------
-- 1. Maintain monthly partitions for telemetry_events
--    p_months_ahead:  number of future months to pre-create (recommended >= 3)
--    p_retain_months: retention in completed months before dropping (default 6)
-- ----------------------------------------------------------------------------
CREATE PROCEDURE sp_maintain_telemetry_events_partitions(
  IN p_months_ahead  INT UNSIGNED,
  IN p_retain_months INT UNSIGNED
)
BEGIN
  DECLARE v_done         TINYINT UNSIGNED DEFAULT 0;
  DECLARE v_offset       INT DEFAULT 0;
  DECLARE v_base_month   DATE;
  DECLARE v_part_month   DATE;
  DECLARE v_next_month   DATE;
  DECLARE v_part_name    VARCHAR(32);
  DECLARE v_part_desc    VARCHAR(64);
  DECLARE v_part_upper   DATE;
  DECLARE v_exists       INT DEFAULT 0;
  DECLARE v_cutoff_date  DATE;
  DECLARE v_max_upper    DATE;

  DECLARE cur_expired CURSOR FOR
    SELECT PARTITION_NAME, PARTITION_DESCRIPTION
    FROM information_schema.PARTITIONS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'telemetry_events'
      AND PARTITION_NAME IS NOT NULL
      AND PARTITION_NAME <> 'p_max'
      AND PARTITION_DESCRIPTION <> 'MAXVALUE'
    ORDER BY PARTITION_ORDINAL_POSITION ASC;

  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_done = 1;

  -- Safety floors: always keep >= 1 month ahead and >= 1 month retained
  IF p_months_ahead IS NULL OR p_months_ahead < 1 THEN
    SET p_months_ahead = 3;
  END IF;
  IF p_retain_months IS NULL OR p_retain_months < 1 THEN
    SET p_retain_months = 6;
  END IF;

  SET v_base_month = STR_TO_DATE(DATE_FORMAT(UTC_DATE(), '%Y-%m-01'), '%Y-%m-%d');

  -- Find current highest non-MAXVALUE upper bound to guarantee strictly increasing RANGE
  SELECT MAX(STR_TO_DATE(REPLACE(PARTITION_DESCRIPTION, '''', ''), '%Y-%m-%d'))
    INTO v_max_upper
  FROM information_schema.PARTITIONS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'telemetry_events'
    AND PARTITION_NAME IS NOT NULL
    AND PARTITION_NAME <> 'p_max'
    AND PARTITION_DESCRIPTION <> 'MAXVALUE';

  -- Step A: Pre-create current month + p_months_ahead future partitions
  SET v_offset = 0;
  WHILE v_offset <= p_months_ahead DO
    SET v_part_month = DATE_ADD(v_base_month, INTERVAL v_offset MONTH);
    SET v_next_month = DATE_ADD(v_part_month, INTERVAL 1 MONTH);
    SET v_part_name  = CONCAT('p', DATE_FORMAT(v_part_month, '%Y%m'));

    SELECT COUNT(*) INTO v_exists
    FROM information_schema.PARTITIONS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'telemetry_events'
      AND PARTITION_NAME = v_part_name;

    IF v_exists = 0 AND (v_max_upper IS NULL OR v_next_month > v_max_upper) THEN
      SET @ddl_sql = CONCAT(
        'ALTER TABLE telemetry_events REORGANIZE PARTITION p_max INTO (',
        'PARTITION ', v_part_name, ' VALUES LESS THAN (''', DATE_FORMAT(v_next_month, '%Y-%m-%d'), '''), ',
        'PARTITION p_max VALUES LESS THAN (MAXVALUE))'
      );
      PREPARE stmt FROM @ddl_sql;
      EXECUTE stmt;
      DEALLOCATE PREPARE stmt;
      SET v_max_upper = v_next_month;
    END IF;

    SET v_offset = v_offset + 1;
  END WHILE;

  -- Step B: Drop expired partitions whose upper bound <= cutoff month start
  -- Example: UTC_DATE = 2027-07-08, retain 6 months -> cutoff = 2027-01-01
  -- Partition p202612 has upper bound '2027-01-01' <= '2027-01-01' -> eligible to drop.
  SET v_cutoff_date = DATE_SUB(v_base_month, INTERVAL p_retain_months MONTH);
  SET v_done = 0;

  OPEN cur_expired;
  drop_loop: LOOP
    FETCH cur_expired INTO v_part_name, v_part_desc;
    IF v_done = 1 THEN
      LEAVE drop_loop;
    END IF;

    SET v_part_upper = STR_TO_DATE(REPLACE(v_part_desc, '''', ''), '%Y-%m-%d');
    IF v_part_upper IS NOT NULL AND v_part_upper <= v_cutoff_date THEN
      SET @ddl_sql = CONCAT('ALTER TABLE telemetry_events DROP PARTITION ', v_part_name);
      PREPARE stmt FROM @ddl_sql;
      EXECUTE stmt;
      DEALLOCATE PREPARE stmt;
    END IF;
  END LOOP;
  CLOSE cur_expired;
END$$

-- ----------------------------------------------------------------------------
-- 2. Maintain quarterly partitions for telemetry_user_daily_active
--    p_quarters_ahead:  future quarters to pre-create (default 4)
--    p_retain_quarters: retention in completed quarters (default 8 = 24 months)
-- ----------------------------------------------------------------------------
CREATE PROCEDURE sp_maintain_daily_active_partitions(
  IN p_quarters_ahead  INT UNSIGNED,
  IN p_retain_quarters INT UNSIGNED
)
BEGIN
  DECLARE v_done         TINYINT UNSIGNED DEFAULT 0;
  DECLARE v_offset       INT DEFAULT 0;
  DECLARE v_cur_year     INT;
  DECLARE v_cur_qtr      INT;
  DECLARE v_base_qtr     DATE;
  DECLARE v_part_qtr     DATE;
  DECLARE v_next_qtr     DATE;
  DECLARE v_part_name    VARCHAR(32);
  DECLARE v_part_desc    VARCHAR(64);
  DECLARE v_part_upper   DATE;
  DECLARE v_exists       INT DEFAULT 0;
  DECLARE v_cutoff_date  DATE;
  DECLARE v_max_upper    DATE;

  DECLARE cur_expired CURSOR FOR
    SELECT PARTITION_NAME, PARTITION_DESCRIPTION
    FROM information_schema.PARTITIONS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'telemetry_user_daily_active'
      AND PARTITION_NAME IS NOT NULL
      AND PARTITION_NAME <> 'p_max'
      AND PARTITION_DESCRIPTION <> 'MAXVALUE'
    ORDER BY PARTITION_ORDINAL_POSITION ASC;

  DECLARE CONTINUE HANDLER FOR NOT FOUND SET v_done = 1;

  IF p_quarters_ahead IS NULL OR p_quarters_ahead < 1 THEN
    SET p_quarters_ahead = 4;
  END IF;
  IF p_retain_quarters IS NULL OR p_retain_quarters < 2 THEN
    SET p_retain_quarters = 8;
  END IF;

  SET v_cur_year = YEAR(UTC_DATE());
  SET v_cur_qtr  = QUARTER(UTC_DATE());
  SET v_base_qtr = STR_TO_DATE(
    CONCAT(v_cur_year, '-', LPAD((v_cur_qtr - 1) * 3 + 1, 2, '0'), '-01'),
    '%Y-%m-%d'
  );

  SELECT MAX(STR_TO_DATE(REPLACE(PARTITION_DESCRIPTION, '''', ''), '%Y-%m-%d'))
    INTO v_max_upper
  FROM information_schema.PARTITIONS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'telemetry_user_daily_active'
    AND PARTITION_NAME IS NOT NULL
    AND PARTITION_NAME <> 'p_max'
    AND PARTITION_DESCRIPTION <> 'MAXVALUE';

  -- Step A: Pre-create current quarter + p_quarters_ahead future quarters
  SET v_offset = 0;
  WHILE v_offset <= p_quarters_ahead DO
    SET v_part_qtr  = DATE_ADD(v_base_qtr, INTERVAL (v_offset * 3) MONTH);
    SET v_next_qtr  = DATE_ADD(v_part_qtr, INTERVAL 3 MONTH);
    SET v_part_name = CONCAT('p', YEAR(v_part_qtr), 'q', QUARTER(v_part_qtr));

    SELECT COUNT(*) INTO v_exists
    FROM information_schema.PARTITIONS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'telemetry_user_daily_active'
      AND PARTITION_NAME = v_part_name;

    IF v_exists = 0 AND (v_max_upper IS NULL OR v_next_qtr > v_max_upper) THEN
      SET @ddl_sql = CONCAT(
        'ALTER TABLE telemetry_user_daily_active REORGANIZE PARTITION p_max INTO (',
        'PARTITION ', v_part_name, ' VALUES LESS THAN (''', DATE_FORMAT(v_next_qtr, '%Y-%m-%d'), '''), ',
        'PARTITION p_max VALUES LESS THAN (MAXVALUE))'
      );
      PREPARE stmt FROM @ddl_sql;
      EXECUTE stmt;
      DEALLOCATE PREPARE stmt;
      SET v_max_upper = v_next_qtr;
    END IF;

    SET v_offset = v_offset + 1;
  END WHILE;

  -- Step B: Drop expired quarterly partitions
  SET v_cutoff_date = DATE_SUB(v_base_qtr, INTERVAL (p_retain_quarters * 3) MONTH);
  SET v_done = 0;

  OPEN cur_expired;
  drop_loop: LOOP
    FETCH cur_expired INTO v_part_name, v_part_desc;
    IF v_done = 1 THEN
      LEAVE drop_loop;
    END IF;

    SET v_part_upper = STR_TO_DATE(REPLACE(v_part_desc, '''', ''), '%Y-%m-%d');
    IF v_part_upper IS NOT NULL AND v_part_upper <= v_cutoff_date THEN
      SET @ddl_sql = CONCAT('ALTER TABLE telemetry_user_daily_active DROP PARTITION ', v_part_name);
      PREPARE stmt FROM @ddl_sql;
      EXECUTE stmt;
      DEALLOCATE PREPARE stmt;
    END IF;
  END LOOP;
  CLOSE cur_expired;
END$$

-- ----------------------------------------------------------------------------
-- 3. Unified lock-protected entry point (safe across multi-replica deployments)
-- ----------------------------------------------------------------------------
CREATE PROCEDURE sp_run_all_partition_maintenance(
  IN p_event_months_ahead    INT UNSIGNED,
  IN p_event_retain_months   INT UNSIGNED,
  IN p_dau_quarters_ahead    INT UNSIGNED,
  IN p_dau_retain_quarters   INT UNSIGNED
)
BEGIN
  DECLARE v_lock_acquired TINYINT DEFAULT 0;

  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    IF v_lock_acquired = 1 THEN
      DO RELEASE_LOCK('telemetry_partition_job');
    END IF;
    RESIGNAL;
  END;

  SELECT COALESCE(GET_LOCK('telemetry_partition_job', 0), 0) INTO v_lock_acquired;
  IF v_lock_acquired = 1 THEN
    CALL sp_maintain_telemetry_events_partitions(p_event_months_ahead, p_event_retain_months);
    CALL sp_maintain_daily_active_partitions(p_dau_quarters_ahead, p_dau_retain_quarters);
    DO RELEASE_LOCK('telemetry_partition_job');
  END IF;
END$$

DELIMITER ;

-- ----------------------------------------------------------------------------
-- 4. Reference Operational Checks (run ad-hoc or via monitoring probe)
-- ----------------------------------------------------------------------------
-- Inspect all partitions & check p_max overflow alert (TABLE_ROWS > 0 => alert!):
-- SELECT
--   TABLE_NAME,
--   PARTITION_NAME,
--   PARTITION_DESCRIPTION AS less_than_bound,
--   TABLE_ROWS,
--   ROUND((DATA_LENGTH + INDEX_LENGTH) / 1024 / 1024, 2) AS size_mb
-- FROM information_schema.PARTITIONS
-- WHERE TABLE_SCHEMA = DATABASE()
--   AND TABLE_NAME IN ('telemetry_events', 'telemetry_user_daily_active')
-- ORDER BY TABLE_NAME, PARTITION_ORDINAL_POSITION;

-- ----------------------------------------------------------------------------
-- 5. Optional Native MySQL Event Scheduler (enable ONLY if app cron is off)
-- ----------------------------------------------------------------------------
-- SET GLOBAL event_scheduler = ON;
-- CREATE EVENT IF NOT EXISTS ev_telemetry_partition_maintenance
--   ON SCHEDULE EVERY 1 DAY
--   STARTS TIMESTAMP(UTC_DATE() + INTERVAL 1 DAY, '00:05:00')
--   DO CALL sp_run_all_partition_maintenance(3, 6, 4, 8);
