use crate::db;
use anyhow::{Context, Result};
use openworker_runtime::store::Session;
use serde_json::json;
use serde_json::Value;
impl db::Database {
    pub(crate) fn observer_sessions(&mut self) -> Result<Vec<Session>> {
        if self.leases.is_empty() {
            return Ok(Vec::new());
        }
        // Discover work without locking every session. Reading and settling receipts
        // still check the lease under the session lock.
        let rows = self.client.query(
            "SELECT s.id, s.epoch, s.data, s.revision
             FROM (SELECT DISTINCT session_id FROM safety_observers) pending
             JOIN sessions s ON s.id = pending.session_id
             WHERE s.owner = $1 AND s.expires > statement_timestamp()
             ORDER BY s.id",
            &[&self.owner],
        )?;
        rows.iter()
            .filter(|row| {
                let id: &str = row.get("id");
                self.leases.get(id).copied() == Some(row.get("epoch"))
            })
            .map(db::metadata)
            .collect()
    }

    pub(crate) fn pending_observers(&mut self, sid: &str) -> Result<Vec<Value>> {
        {
            let epoch = self.epoch(sid)?;
            let mut tx = self.client.transaction()?;
            db::locked(&mut tx, sid, Some((&self.owner, epoch)))?;
            let result=tx.query("SELECT cursor,hook_name,hook_version,hook,record,turn_id,attempts,next_ms FROM safety_observers WHERE session_id=$1 ORDER BY next_ms,cursor,hook_name LIMIT 64",&[&sid])?.into_iter().map(|r|json!({"cursor":r.get::<_,i64>(0),"name":r.get::<_,String>(1),"version":r.get::<_,String>(2),"hook":r.get::<_,Value>(3),"record":r.get::<_,Value>(4),"turnId":r.get::<_,Option<String>>(5),"attempts":r.get::<_,i32>(6),"nextMs":r.get::<_,i64>(7)})).collect();
            tx.commit()?;
            Ok(result)
        }
    }
    pub(crate) fn settle_observer(&mut self, sid: &str, r: &Value, success: bool) -> Result<()> {
        let epoch = self.epoch(sid)?;
        let mut tx = self.client.transaction()?;
        db::locked(&mut tx, sid, Some((&self.owner, epoch)))?;
        let cursor = r["cursor"].as_i64().context("Invalid cursor")?;
        let name = r["name"].as_str().context("Invalid name")?;
        let version = r["version"].as_str().context("Invalid version")?;
        if success {
            tx.execute("DELETE FROM safety_observers WHERE session_id=$1 AND cursor=$2 AND hook_name=$3 AND hook_version=$4",&[&sid,&cursor,&name,&version])?;
        } else {
            let now = openworker_runtime::store::now_ms() as i64;
            tx.execute("UPDATE safety_observers SET attempts=LEAST(attempts+1,30),next_ms=$5::bigint+LEAST(300000,1000*(1<<LEAST(attempts,8))) WHERE session_id=$1 AND cursor=$2 AND hook_name=$3 AND hook_version=$4",&[&sid,&cursor,&name,&version,&now])?;
        }
        tx.commit()?;
        Ok(())
    }
}
