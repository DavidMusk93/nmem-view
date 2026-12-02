//! Read explicit semantic links from the local edge gateway without changing its store.
use anyhow::{bail, Context, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

const LIMIT: usize = 512 * 1024;
const ENDPOINT: &str = "http://127.0.0.1:14242/mcp/";

#[derive(Debug, Serialize)]
pub struct LiveRelation {
    pub direction: String,
    pub relation_type: String,
    pub target_id: String,
    pub target_title: String,
}

async fn bounded_json(mut response: reqwest::Response) -> Result<Value> {
    if !response.status().is_success() {
        bail!("gateway request failed");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if bytes.len().saturating_add(chunk.len()) > LIMIT {
            bail!("gateway response too large");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn parse_owner_relations(payload: &Value, focus: &str, space: &str) -> Result<Vec<LiveRelation>> {
    let result = &payload["result"];
    if result["isError"] != false || result["_meta"]["nmem-edge"]["execution_source"] != "owner" {
        bail!("authoritative relation source unavailable");
    }
    let text = result["content"]
        .as_array()
        .and_then(|items| {
            items.iter().find_map(|item| {
                (item["type"] == "text")
                    .then(|| item["text"].as_str())
                    .flatten()
            })
        })
        .context("relation response missing content")?;
    let data: Value = serde_json::from_str(text)?;
    if data["memory_id"] != focus {
        bail!("relation focus mismatch");
    }
    let rows = data["relations"]
        .as_array()
        .context("relation list missing")?;
    let mut out = Vec::new();
    for row in rows {
        if row["status"] != "active"
            || row["source_space_id"] != space
            || row["target_space_id"] != space
        {
            continue;
        }
        let source = row["source_memory_id"].as_str().unwrap_or_default();
        let target = row["target_memory_id"].as_str().unwrap_or_default();
        let (direction, id, title) = if source == focus && !target.is_empty() {
            (
                "out",
                target,
                row["target_title"].as_str().unwrap_or(target),
            )
        } else if target == focus && !source.is_empty() {
            ("in", source, row["source_title"].as_str().unwrap_or(source))
        } else {
            continue;
        };
        let Some(kind) = row["relation_type"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        out.push(LiveRelation {
            direction: direction.into(),
            relation_type: kind.into(),
            target_id: id.into(),
            target_title: title.into(),
        });
    }
    Ok(out)
}

/// Default space only: the gateway's loopback session uses its default identity.
pub async fn fetch_owner_relations(focus: &str, space: &str) -> Result<Vec<LiveRelation>> {
    fetch_from(ENDPOINT, focus, space).await
}

async fn fetch_from(endpoint: &str, focus: &str, space: &str) -> Result<Vec<LiveRelation>> {
    if space != "default" {
        bail!("gateway space not configured");
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;
    let response = client.post(endpoint).header("Accept", "application/json, text/event-stream").json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"nmem-view","version":"1"}}})).send().await.context("gateway initialize")?;
    let session = response
        .headers()
        .get("mcp-session-id")
        .context("gateway session missing")?
        .to_str()?
        .to_owned();
    let result = async {
        let _ = bounded_json(response).await?;
        let response = client.post(endpoint).header("Accept", "application/json, text/event-stream").header("mcp-session-id", &session).json(&json!({"jsonrpc":"2.0","method":"notifications/initialized"})).send().await.context("gateway notification")?;
        if !response.status().is_success() { bail!("gateway initialization failed"); }
        let response = client.post(endpoint).header("Accept", "application/json, text/event-stream").header("mcp-session-id", &session).json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"memory_relation_list","arguments":{"memory_id":focus,"limit":200}}})).send().await.context("gateway relation call")?;
        parse_owner_relations(&bounded_json(response).await.context("read relation response")?, focus, space)
    }.await;
    // Release the gateway session even when the read fails.
    let _ = client
        .delete(endpoint)
        .header("mcp-session-id", &session)
        .timeout(Duration::from_secs(1))
        .send()
        .await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn gateway_session_reads_owner_and_is_closed() {
        use axum::{
            extract::State,
            http::{HeaderMap, StatusCode},
            response::IntoResponse,
            routing::post,
            Json, Router,
        };
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        let closed = Arc::new(AtomicBool::new(false));
        let router = Router::new()
            .route("/mcp/", post(|headers: HeaderMap, Json(value): Json<Value>| async move {
                match value["method"].as_str() {
                    Some("initialize") => (StatusCode::OK, [("mcp-session-id", "test-session")], Json(json!({"jsonrpc":"2.0","id":1,"result":{}}))).into_response(),
                    Some("notifications/initialized") => StatusCode::ACCEPTED.into_response(),
                    Some("tools/call") => {
                        assert_eq!(headers.get("mcp-session-id").unwrap(), "test-session");
                        let content = json!({"memory_id":"focus","relations":[{"status":"active","source_space_id":"default","target_space_id":"default","source_memory_id":"focus","target_memory_id":"target","relation_type":"depends_on"}]}).to_string();
                        Json(json!({"result":{"isError":false,"_meta":{"nmem-edge":{"execution_source":"owner"}},"content":[{"type":"text","text":content}]}})).into_response()
                    }
                    _ => StatusCode::BAD_REQUEST.into_response(),
                }
            }).delete(|State(closed): State<Arc<AtomicBool>>| async move { closed.store(true, Ordering::SeqCst); StatusCode::NO_CONTENT }))
            .with_state(Arc::clone(&closed));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let links = fetch_from(&format!("http://{address}/mcp/"), "focus", "default")
            .await
            .unwrap();
        assert_eq!(links[0].target_id, "target");
        assert!(closed.load(Ordering::SeqCst));
        task.abort();
    }

    #[test]
    fn accepts_only_active_owner_relations_in_the_same_space() {
        let rows = json!({"memory_id":"focus","relations":[
            {"status":"active","source_space_id":"default","target_space_id":"default","source_memory_id":"focus","target_memory_id":"target","target_title":"Target","relation_type":"depends_on"},
            {"status":"deleted","source_space_id":"default","target_space_id":"default","source_memory_id":"focus","target_memory_id":"deleted","relation_type":"depends_on"},
            {"status":"active","source_space_id":"default","target_space_id":"private","source_memory_id":"focus","target_memory_id":"private","relation_type":"depends_on"},
            {"status":"active","source_space_id":"default","target_space_id":"default","source_memory_id":"unrelated","target_memory_id":"other","relation_type":"depends_on"}
        ]});
        let mut response = json!({"result":{"isError":false,"_meta":{"nmem-edge":{"execution_source":"owner"}},"content":[{"type":"text","text":rows.to_string()}]}});
        let links = parse_owner_relations(&response, "focus", "default").unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].target_id, "target");
        assert_eq!(links[0].relation_type, "depends_on");
        assert_eq!(links[0].direction, "out");
        response["result"]["_meta"]["nmem-edge"]["execution_source"] = json!("local");
        assert!(parse_owner_relations(&response, "focus", "default").is_err());
        assert!(parse_owner_relations(&response, "different-focus", "default").is_err());
    }
}
