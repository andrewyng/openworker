-- Parameters: service, start of lookback, scan time, inactivity in ms
-- (zero for legacy marker-only policies), turn mode, tag, policy and revision.
-- The first qualifying gap wins, even when a later span arrives before the
-- scanner wakes up. Retries are deduplicated at ingest, before this window.
WITH arrivals AS (
    SELECT sid, received, seq,
           lead(received) OVER (PARTITION BY sid ORDER BY received, seq) AS next_at
    FROM spans
    WHERE app = ?1 AND received<=?3 AND ?4 > 0 AND NOT ?5
      AND coalesce(json_extract(data,'$.has_session'), sid <> trace)
), boundaries AS (
    SELECT sid, '' AS unit, received + ?4 AS closed_at, seq AS through_seq, 'inactivity' AS reason,
           received + ?4 AS priority
    FROM arrivals
    WHERE received + ?4 <= ?3 AND (next_at IS NULL OR next_at >= received + ?4)
    UNION ALL
    SELECT sid, CASE WHEN ?5 THEN coalesce(json_extract(data,'$.turn_hash'), trace) ELSE '' END,
           end, NULL, 'marker',
           -- Legacy and turn policies use the last explicit completion time.
           -- A backdated marker received after inactivity cannot reopen a session.
           CASE WHEN ?4=0 OR ?5 THEN -end ELSE received END
    FROM spans
    WHERE app = ?1 AND received<=?3 AND end <= ?3
      AND (json_extract(data,'$.closed') = 1 OR (?5 AND json_extract(data,'$.turn_closed') = 1))
), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY sid,unit ORDER BY priority, reason, through_seq) AS position
    FROM boundaries
)
SELECT sid, unit, closed_at, through_seq, reason
FROM ranked b
WHERE position = 1 AND closed_at >= ?2
  AND NOT EXISTS (
      SELECT 1 FROM online o WHERE o.app=?1 AND o.policy=?7 AND o.rev=?8 AND o.sid=b.sid AND o.turn=b.unit
  )
  AND (?6='' OR EXISTS (
      SELECT 1 FROM spans s WHERE s.app=?1 AND s.sid=b.sid
      AND json_extract(s.data,'$.tag')=?6
      AND (CASE WHEN b.through_seq IS NULL THEN s.end <= b.closed_at ELSE s.seq <= b.through_seq END)
      AND (NOT ?5 OR coalesce(json_extract(s.data,'$.turn_hash'),s.trace)=b.unit)
  ))
  -- A session belongs to one project and agent. Never grade a mixed identity.
  AND (NOT ?12 OR NOT EXISTS (
      SELECT 1 FROM spans s WHERE s.app=?1 AND s.sid=b.sid
       AND (json_extract(data,'$.tag') GLOB 'trial-*' OR json_extract(data,'$.tag') GLOB 'trial:*')))
  AND (?9 IS NULL OR EXISTS (
    SELECT 1 FROM spans s WHERE s.app=?1 AND s.sid=b.sid
    GROUP BY s.sid HAVING min(seq)>?11
      AND min(coalesce(json_extract(data,'$.attributes."openworker.project.id"'),json_extract(data,'$.resource."openworker.project.id"')))=?9
      AND max(coalesce(json_extract(data,'$.attributes."openworker.project.id"'),json_extract(data,'$.resource."openworker.project.id"')))=?9
      AND min(coalesce(json_extract(data,'$.attributes."openworker.agent.id"'),json_extract(data,'$.resource."openworker.agent.id"')))=?10
      AND max(coalesce(json_extract(data,'$.attributes."openworker.agent.id"'),json_extract(data,'$.resource."openworker.agent.id"')))=?10
      -- An attribute cannot override a conflicting resource identity.
      AND count(CASE WHEN json_extract(data,'$.resource."openworker.project.id"')<>?9
                       OR json_extract(data,'$.resource."openworker.agent.id"')<>?10 THEN 1 END)=0
      AND count(distinct json_extract(data,'$.tag'))<=1
  ))
ORDER BY closed_at DESC, sid, unit
