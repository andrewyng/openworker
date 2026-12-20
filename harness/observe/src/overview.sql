-- Select a bounded window of sessions, keeping all spans within each selected session.
WITH recent AS (
    SELECT sid,max(end) AS latest FROM spans WHERE app=?1 GROUP BY sid ORDER BY latest DESC, sid LIMIT 5001
), attrs AS (
    SELECT s.sid,s.start,s.end,s.seq,s.data,s.trace,
     coalesce(json_extract(data,'$.attributes."openworker.project.id"'),json_extract(data,'$.resource."openworker.project.id"')) AS project,
     coalesce(json_extract(data,'$.attributes."openworker.agent.id"'),json_extract(data,'$.resource."openworker.agent.id"')) AS agent,
     coalesce(json_extract(data,'$.attributes."openworker.variation.id"'),json_extract(data,'$.resource."openworker.variation.id"')) AS variation,
     coalesce(json_extract(data,'$.attributes."openworker.run.id"'),json_extract(data,'$.resource."openworker.run.id"')) AS batch,
     coalesce(json_extract(data,'$.attributes."openworker.test_set.id"'),json_extract(data,'$.resource."openworker.test_set.id"')) AS test_set,
     coalesce(json_extract(data,'$.attributes."openworker.test_set.revision"'),json_extract(data,'$.resource."openworker.test_set.revision"')) AS rev,
     coalesce(json_extract(data,'$.attributes."openworker.case.id"'),json_extract(data,'$.resource."openworker.case.id"')) AS test,
     json_extract(data,'$.tag') AS tag,
     json_extract(data,'$.tool') AS tool
     FROM spans s JOIN recent USING(sid) WHERE s.app=?1
), grouped AS (
 SELECT sid,min(start) AS first,max(end) AS last,count(*) AS spans,
  count(distinct coalesce(json_extract(data,'$.turn_hash'),trace)) AS turns,
  max(project) AS project,coalesce(max(agent),max(json_extract(data,'$.attributes."gen_ai.agent.name"'))) AS agent,
  max(variation) AS variation,max(json_extract(data,'$.attributes."openworker.revision"')) AS revision,
  max(batch) AS batch,max(test_set) AS test_set,max(rev) AS rev,max(test) AS test,
  max(tag) AS tag,
  count(distinct tag)>1 OR count(distinct test_set)>1 OR count(distinct rev)>1 OR count(distinct test)>1 OR count(distinct agent)>1 OR count(distinct project)>1 OR count(distinct variation)>1 OR count(distinct batch)>1 AS conflict,
  max(json_extract(data,'$.model')) AS model,
  json_group_array(distinct json_extract(data,'$.model')) FILTER (WHERE json_extract(data,'$.model') IS NOT NULL) AS models,
  json_group_array(distinct tool) FILTER (WHERE tool IS NOT NULL) AS tools,
  sum(json_extract(data,'$.usage.input')+json_extract(data,'$.usage.output')) AS tokens,
  sum(json_extract(data,'$.cost')) AS cost,
  count(distinct coalesce(json_extract(data,'$.turn_hash'),trace)) FILTER (WHERE json_type(data,'$.guardrails.configured')='array' AND json_extract(data,'$.operation')!='safety.check') AS rosters,
  count(CASE WHEN json_extract(data,'$.sdk')=1 THEN json_extract(data,'$.attributes."observe.eval.passed"') END) AS scores,
  sum(CASE WHEN json_extract(data,'$.outcome') IN ('error','failed','blocked','denied') THEN 1 ELSE 0 END) AS errors
 FROM attrs GROUP BY sid
)
SELECT json_object('id',sid,'start',first,'end',last,'turns',turns,'spans',spans,
 'project',project,'agent',agent,'variation',variation,'revision',revision,'batch',batch,'test_set',test_set,'rev',rev,'test',test,
 'tag',tag,'conflict',conflict,'model',model,'models',json(models),'tools',json(tools),'tokens',tokens,'cost',cost,'guards',(SELECT count(*) FROM guardrail_hits h WHERE h.app=?1 AND h.sid=g.sid),
 'guardCount',CASE WHEN rosters=turns THEN (SELECT count(distinct value) FROM attrs a,json_each(a.data,'$.guardrails.configured') WHERE a.sid=g.sid) END,
 'rulesHit',(SELECT count(distinct json_array(json_extract(d.value,'$.check'),json_extract(d.value,'$.version')))
      FROM attrs a,json_each(a.data,'$.guardrails.decisions') d WHERE a.sid=g.sid AND json_extract(d.value,'$.outcome') IN ('blocked','alerted','redacted','would_block')),
 'checks',(SELECT json_group_array(coalesce(json_extract(j.value,'$.status'),o.status)) FROM online o
     LEFT JOIN json_each(o.report,'$.grade.checks') j WHERE o.app=?1 AND o.sid=g.sid),
 'meter',(SELECT json_group_array(json_array(hour,amount)) FROM
      (SELECT a.start hour,sum(json_extract(data,'$.usage.input')+json_extract(data,'$.usage.output')) amount
       FROM attrs a WHERE a.sid=g.sid AND json_extract(data,'$.usage.input') IS NOT NULL GROUP BY hour HAVING amount IS NOT NULL)),
 'scores',scores,'errors',errors,
 'question',(SELECT substr(json_extract(s.data,'$.input'),1,200) FROM spans s WHERE s.app=?1 AND s.sid=g.sid
      AND json_extract(s.data,'$.tool') IS NULL AND json_type(s.data,'$.input')='text'
      ORDER BY s.start,s.seq LIMIT 1),
 'grade',(SELECT CASE WHEN max(status='fail') THEN 'fail' WHEN min(status='pass') THEN 'pass'
       WHEN count(*)>0 THEN 'unknown' END FROM online o WHERE o.app=?1 AND o.sid=g.sid))
FROM grouped g ORDER BY last DESC,sid
