-- Repair what 1.294.0 stored from the FT8 Showdown feed.
--
-- A steal reaches the feed as two rows at the same second: the thief's (+30, `previous`
-- naming the victim, `stolen: 1`) and the victim's own row for the same station, band and
-- mode, carrying the loss as negative points. 1.294.0 took `stolen` for the amount, so every
-- steal says it cost the victim 1, and kept the victim's row as a duplicate contact of theirs.
-- Fold each loss into its steal, as parseState now does, and drop the loss rows. Holdings
-- were never wrong: duplicates are skipped when they are replayed.

-- Every stored amount is the flag. Unknown until a loss row says otherwise.
UPDATE `Ft8sdEvent` SET `stolen` = NULL WHERE `type` = 'steal';

UPDATE `Ft8sdEvent` AS s
  JOIN `Ft8sdEvent` AS l
    ON l.`at` = s.`at` AND l.`station` = s.`victim` AND l.`contact` = s.`contact`
   AND l.`band` = s.`band` AND l.`mode` = s.`mode` AND l.`type` <> 'steal'
   SET s.`stolen` = GREATEST(0, -l.`points`)
 WHERE s.`type` = 'steal';

DELETE l FROM `Ft8sdEvent` AS l
  JOIN `Ft8sdEvent` AS s
    ON l.`at` = s.`at` AND l.`station` = s.`victim` AND l.`contact` = s.`contact`
   AND l.`band` = s.`band` AND l.`mode` = s.`mode` AND s.`type` = 'steal'
 WHERE l.`type` <> 'steal';

-- A loss whose steal was never seen is nobody's contact.
DELETE FROM `Ft8sdEvent` WHERE `type` <> 'steal' AND `points` < 0;
