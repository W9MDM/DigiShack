-- The FT8 Showdown scoreboard feed, accumulated.
--
-- ft8showdown.com publishes its last 25 contacts as JSON, and a holding lasts the whole
-- competition week (Monday 00:00 UTC). The bridge restarts several times a day, so who holds
-- which station on which band and mode this week has to be kept here rather than in memory.
CREATE TABLE `Ft8sdEvent` (
  `id`        VARCHAR(191) NOT NULL,
  `at`        DATETIME(3)  NOT NULL,
  `type`      VARCHAR(8)   NOT NULL,
  `station`   VARCHAR(20)  NOT NULL,
  `contact`   VARCHAR(20)  NOT NULL,
  `band`      VARCHAR(8)   NOT NULL,
  `mode`      VARCHAR(4)   NOT NULL,
  `points`    INTEGER      NOT NULL,
  `victim`    VARCHAR(20)  NULL,
  `stolen`    INTEGER      NULL,
  `createdAt` DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  UNIQUE INDEX `Ft8sdEvent_at_station_contact_band_mode_key`(`at`, `station`, `contact`, `band`, `mode`),
  INDEX `Ft8sdEvent_at_idx`(`at`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
