use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MINUTE: i64 = 60_000;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;
const DEFAULT_RETENTION_DAYS: i64 = 7;
const DEFAULT_RECENT_CAPACITY: usize = 1800;
const DEFAULT_HISTORY_POINTS: usize = 1800;
const DEFAULT_PORT: u16 = 8381;
const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
struct Point {
    time: i64,
    cpu: f64,
    gpu: f64,
    memory: f64,
    disk: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct Sample {
    time: i64,
    cpu: f64,
    gpu: Option<f64>,
    memory: f64,
    disk: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    memory_used: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    memory_total: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disk_used: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disk_total: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cores: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    power: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<f64>,
}

impl Default for Sample {
    fn default() -> Self {
        Self {
            time: 0,
            cpu: 0.0,
            gpu: None,
            memory: 0.0,
            disk: 0.0,
            memory_used: None,
            memory_total: None,
            disk_used: None,
            disk_total: None,
            cores: None,
            power: None,
            temperature: None,
        }
    }
}

struct Store {
    conn: Connection,
    recent: HashMap<String, Vec<Point>>,
    retention_days: i64,
    recent_capacity: usize,
    last_prune: i64,
}

struct Request {
    method: String,
    target: String,
    body: Vec<u8>,
}

struct Response {
    status: u16,
    body: String,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

fn clamp(value: f64, min: f64, max: f64) -> f64 {
    value.min(max).max(min)
}

fn text(value: Option<&Value>, fallback: &str, limit: usize) -> String {
    match value.and_then(Value::as_str) {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                fallback.to_string()
            } else {
                trimmed.chars().take(limit).collect()
            }
        }
        None => fallback.to_string(),
    }
}

fn parse_sample(value: &Value) -> Option<Sample> {
    let object = value.as_object()?;
    let time = finite(object.get("time")?)?;
    let cpu = finite(object.get("cpu")?)?;
    let memory = finite(object.get("memory")?)?;
    let disk = finite(object.get("disk")?)?;
    let gpu = match object.get("gpu") {
        None | Some(Value::Null) => None,
        Some(raw) => Some(clamp(finite(raw)?, 0.0, 100.0)),
    };
    let optional = |key: &str| {
        object
            .get(key)
            .and_then(finite)
            .map(|number| number.max(0.0))
    };
    Some(Sample {
        time: time.round() as i64,
        cpu: clamp(cpu, 0.0, 100.0),
        gpu,
        memory: clamp(memory, 0.0, 100.0),
        disk: clamp(disk, 0.0, 100.0),
        memory_used: optional("memoryUsed"),
        memory_total: optional("memoryTotal"),
        disk_used: optional("diskUsed"),
        disk_total: optional("diskTotal"),
        cores: optional("cores"),
        power: optional("power"),
        temperature: optional("temperature"),
    })
}

fn to_point(sample: &Sample) -> Point {
    Point {
        time: sample.time,
        cpu: sample.cpu,
        gpu: sample.gpu.unwrap_or(0.0),
        memory: sample.memory,
        disk: sample.disk,
    }
}

fn compact_points(samples: Vec<Point>, limit: usize) -> Vec<Point> {
    if samples.len() <= limit || limit == 0 {
        return samples;
    }
    let size = (samples.len() + limit - 1) / limit;
    let mut result = Vec::with_capacity(limit);
    for group in samples.chunks(size) {
        let count = group.len() as f64;
        let average = Point {
            time: group[0].time,
            cpu: group.iter().map(|point| point.cpu).sum::<f64>() / count,
            gpu: group.iter().map(|point| point.gpu).sum::<f64>() / count,
            memory: group.iter().map(|point| point.memory).sum::<f64>() / count,
            disk: group.iter().map(|point| point.disk).sum::<f64>() / count,
        };
        result.push(average);
    }
    result
}

impl Store {
    fn open(path: &str, retention_days: i64, recent_capacity: usize) -> Result<Self, String> {
        if path != ":memory:" {
            if let Some(parent) = Path::new(path).parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
                }
            }
        }
        let conn = Connection::open(path).map_err(|error| error.to_string())?;
        let _ = conn.pragma_update(None, "journal_mode", "WAL");
        let _ = conn.pragma_update(None, "synchronous", "NORMAL");
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS machines (
              id TEXT PRIMARY KEY,
              label TEXT NOT NULL,
              platform TEXT NOT NULL,
              version TEXT NOT NULL,
              cores INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              latest TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS minutes (
              machine TEXT NOT NULL,
              time INTEGER NOT NULL,
              cpu REAL NOT NULL,
              gpu REAL NOT NULL,
              memory REAL NOT NULL,
              disk REAL NOT NULL,
              count INTEGER NOT NULL,
              PRIMARY KEY (machine, time)
            );
            CREATE INDEX IF NOT EXISTS minutes_time ON minutes(time);
            ",
        )
        .map_err(|error| error.to_string())?;
        let mut store = Self {
            conn,
            recent: HashMap::new(),
            retention_days,
            recent_capacity,
            last_prune: 0,
        };
        store.prune(now_ms())?;
        Ok(store)
    }

    fn prune(&mut self, now: i64) -> Result<(), String> {
        let cutoff = now - self.retention_days * DAY;
        self.conn
            .execute("DELETE FROM minutes WHERE time < ?1", params![cutoff])
            .map_err(|error| error.to_string())?;
        self.conn
            .execute(
                "DELETE FROM machines WHERE updated_at < ?1",
                params![cutoff],
            )
            .map_err(|error| error.to_string())?;
        self.last_prune = now;
        Ok(())
    }

    fn record(&mut self, payload: &Value) -> Result<Option<String>, String> {
        let Some(body) = payload.as_object() else {
            return Ok(None);
        };
        let Some(meta) = body.get("machine").and_then(Value::as_object) else {
            return Ok(None);
        };
        let id = text(meta.get("id"), "", 128);
        if id.is_empty() {
            return Ok(None);
        }
        let Some(sample) = body.get("sample").and_then(parse_sample) else {
            return Ok(None);
        };
        let label = text(meta.get("label"), &id, 128);
        let platform = text(meta.get("platform"), "unknown", 32);
        let version = text(meta.get("version"), "unknown", 64);
        let cores = meta
            .get("cores")
            .and_then(finite)
            .or(sample.cores)
            .unwrap_or(0.0)
            .max(0.0)
            .round() as i64;
        let now = now_ms();
        let latest = serde_json::to_string(&sample).map_err(|error| error.to_string())?;
        self.conn
            .execute(
                "INSERT INTO machines (id, label, platform, version, cores, updated_at, latest)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(id) DO UPDATE SET
                   label = excluded.label,
                   platform = excluded.platform,
                   version = excluded.version,
                   cores = excluded.cores,
                   updated_at = excluded.updated_at,
                   latest = excluded.latest",
                params![id, label, platform, version, cores, now, latest],
            )
            .map_err(|error| error.to_string())?;

        let point = to_point(&sample);
        let bucket = (point.time / MINUTE) * MINUTE;
        self.conn
            .execute(
                "INSERT INTO minutes (machine, time, cpu, gpu, memory, disk, count)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1)
                 ON CONFLICT(machine, time) DO UPDATE SET
                   cpu = (minutes.cpu * minutes.count + excluded.cpu) / (minutes.count + 1),
                   gpu = (minutes.gpu * minutes.count + excluded.gpu) / (minutes.count + 1),
                   memory = (minutes.memory * minutes.count + excluded.memory) / (minutes.count + 1),
                   disk = (minutes.disk * minutes.count + excluded.disk) / (minutes.count + 1),
                   count = minutes.count + 1",
                params![id, bucket, point.cpu, point.gpu, point.memory, point.disk],
            )
            .map_err(|error| error.to_string())?;

        let points = self.recent.entry(id.clone()).or_default();
        points.push(point);
        if points.len() > self.recent_capacity {
            let excess = points.len() - self.recent_capacity;
            points.drain(0..excess);
        }
        if now - self.last_prune >= HOUR {
            self.prune(now)?;
        }
        Ok(Some(id))
    }

    fn live(&self) -> Result<Value, String> {
        let mut statement = self
            .conn
            .prepare("SELECT id, label, platform, version, cores, updated_at, latest FROM machines ORDER BY id")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, String>(6)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        let mut machines = Vec::new();
        for row in rows {
            let (id, label, platform, version, cores, updated_at, latest) =
                row.map_err(|error| error.to_string())?;
            let Ok(sample) = serde_json::from_str::<Sample>(&latest) else {
                continue;
            };
            machines.push(json!({
                "id": id,
                "label": label,
                "platform": platform,
                "version": version,
                "cores": cores,
                "updatedAt": updated_at,
                "latest": sample,
            }));
        }
        Ok(json!({ "now": now_ms(), "machines": machines }))
    }

    fn history(&self, minutes: f64, now: i64) -> Result<Value, String> {
        let max_window = 43_200i64.min(self.retention_days * 1440).max(1);
        let window = (minutes.floor() as i64).clamp(1, max_window);
        let from = now - window * MINUTE;
        let mut statement = self
            .conn
            .prepare("SELECT id FROM machines ORDER BY id")
            .map_err(|error| error.to_string())?;
        let ids = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        let mut machines = Vec::new();
        for id in ids {
            let recent = self.recent.get(&id).cloned().unwrap_or_default();
            let recent_start = recent.first().map(|point| point.time).unwrap_or(now);
            let mut saved_statement = self
                .conn
                .prepare(
                    "SELECT time, cpu, gpu, memory, disk FROM minutes
                     WHERE machine = ?1 AND time >= ?2 AND time + ?3 <= ?4
                     ORDER BY time",
                )
                .map_err(|error| error.to_string())?;
            let saved = saved_statement
                .query_map(params![id, from, MINUTE, recent_start], |row| {
                    Ok(Point {
                        time: row.get(0)?,
                        cpu: row.get(1)?,
                        gpu: row.get(2)?,
                        memory: row.get(3)?,
                        disk: row.get(4)?,
                    })
                })
                .map_err(|error| error.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            let mut points = saved;
            points.extend(recent.into_iter().filter(|point| point.time >= from));
            let samples = compact_points(points, DEFAULT_HISTORY_POINTS);
            machines.push(json!({ "id": id, "samples": samples }));
        }
        Ok(json!({ "now": now, "machines": machines }))
    }
}

fn parse_target(target: &str) -> (&str, Option<&str>) {
    match target.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (target, None),
    }
}

fn query_value<'a>(query: Option<&'a str>, key: &str) -> Option<&'a str> {
    let query = query?;
    for pair in query.split('&') {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        if name == key {
            return Some(value);
        }
    }
    None
}

fn json_response(body: Value, status: u16) -> Response {
    Response {
        status,
        body: serde_json::to_string(&body)
            .unwrap_or_else(|_| "{\"error\":\"serialization failed\"}".to_string()),
    }
}

fn error_response(status: u16, message: &str) -> Response {
    json_response(json!({ "error": message }), status)
}

fn handle_request(store: &Arc<Mutex<Store>>, request: &Request) -> Response {
    let (path, query) = parse_target(&request.target);
    match (request.method.as_str(), path) {
        ("GET", "/health") => {
            let store = match store.lock() {
                Ok(store) => store,
                Err(_) => return error_response(500, "Store unavailable"),
            };
            match store
                .conn
                .query_row("SELECT COUNT(*) FROM machines", [], |row| {
                    row.get::<_, i64>(0)
                }) {
                Ok(count) => json_response(json!({ "ok": true, "machines": count }), 200),
                Err(error) => error_response(500, &error.to_string()),
            }
        }
        ("GET", "/live") => {
            let store = match store.lock() {
                Ok(store) => store,
                Err(_) => return error_response(500, "Store unavailable"),
            };
            match store.live() {
                Ok(body) => json_response(body, 200),
                Err(error) => error_response(500, &error),
            }
        }
        ("GET", "/history") => {
            let requested = query_value(query, "minutes")
                .and_then(|value| value.parse::<f64>().ok())
                .filter(|value| value.is_finite())
                .unwrap_or(15.0);
            let store = match store.lock() {
                Ok(store) => store,
                Err(_) => return error_response(500, "Store unavailable"),
            };
            match store.history(requested, now_ms()) {
                Ok(body) => json_response(body, 200),
                Err(error) => error_response(500, &error),
            }
        }
        ("POST", "/sample") => {
            if request.body.len() > MAX_BODY_BYTES {
                return error_response(413, "Payload too large");
            }
            let payload: Value = match serde_json::from_slice(&request.body) {
                Ok(payload) => payload,
                Err(_) => return error_response(400, "Invalid sample"),
            };
            let mut store = match store.lock() {
                Ok(store) => store,
                Err(_) => return error_response(500, "Store unavailable"),
            };
            match store.record(&payload) {
                Ok(Some(machine)) => json_response(json!({ "ok": true, "machine": machine }), 200),
                Ok(None) => error_response(400, "Invalid sample"),
                Err(error) => error_response(500, &error),
            }
        }
        _ => error_response(404, "Not found"),
    }
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn read_request(stream: &mut TcpStream) -> Result<Request, (u16, String)> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        let read = stream
            .read(&mut chunk)
            .map_err(|error| (400, error.to_string()))?;
        if read == 0 {
            return Err((400, "Empty request".to_string()));
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(position) = find_subsequence(&buffer, b"\r\n\r\n") {
            header_end = position;
            break;
        }
        if buffer.len() > MAX_HEADER_BYTES {
            return Err((431, "Headers too large".to_string()));
        }
    }
    let head = String::from_utf8_lossy(&buffer[..header_end]);
    let mut lines = head.split("\r\n");
    let request_line = lines
        .next()
        .ok_or((400, "Invalid request line".to_string()))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or((400, "Missing method".to_string()))?
        .to_string();
    let target = parts
        .next()
        .ok_or((400, "Missing target".to_string()))?
        .to_string();
    let mut content_length = 0usize;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                content_length = value
                    .trim()
                    .parse::<usize>()
                    .map_err(|_| (400, "Invalid content length".to_string()))?;
            }
        }
    }
    if content_length > MAX_BODY_BYTES {
        return Err((413, "Payload too large".to_string()));
    }
    let body_start = header_end + 4;
    let mut body = buffer[body_start..].to_vec();
    while body.len() < content_length {
        let read = stream
            .read(&mut chunk)
            .map_err(|error| (400, error.to_string()))?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
        if body.len() > MAX_BODY_BYTES {
            return Err((413, "Payload too large".to_string()));
        }
    }
    if body.len() < content_length {
        return Err((400, "Incomplete body".to_string()));
    }
    body.truncate(content_length);
    Ok(Request {
        method,
        target,
        body,
    })
}

fn status_text(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        _ => "Internal Server Error",
    }
}

fn write_response(stream: &mut TcpStream, response: Response) -> std::io::Result<()> {
    let body = response.body.as_bytes();
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        response.status,
        status_text(response.status),
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn handle_connection(mut stream: TcpStream, store: Arc<Mutex<Store>>) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let response = match read_request(&mut stream) {
        Ok(request) => handle_request(&store, &request),
        Err((status, message)) => error_response(status, &message),
    };
    let _ = write_response(&mut stream, response);
}

fn env_or(key: &str, default: &str) -> String {
    env::var(key)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| default.to_string())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let port = env_or("OPENCODE_STATS_HUB_PORT", &DEFAULT_PORT.to_string())
        .parse::<u16>()
        .unwrap_or(DEFAULT_PORT);
    let host = env_or("OPENCODE_STATS_HUB_HOST", "127.0.0.1");
    let db_path = env_or(
        "OPENCODE_STATS_HUB_DB",
        &format!(
            "{}/.local/share/opencode-stats-hub/hub.sqlite",
            env_or("HOME", ".")
        ),
    );
    let store = Store::open(&db_path, DEFAULT_RETENTION_DAYS, DEFAULT_RECENT_CAPACITY)
        .map_err(|error| format!("could not open {}: {}", db_path, error))?;
    let store = Arc::new(Mutex::new(store));
    let listener = TcpListener::bind((host.as_str(), port))?;
    let local = listener.local_addr()?;
    println!(
        "opencode-stats hub listening on http://{}:{}",
        local.ip(),
        local.port()
    );
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                let store = Arc::clone(&store);
                thread::spawn(move || handle_connection(stream, store));
            }
            Err(error) => eprintln!("opencode-stats hub accept failed: {}", error),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(time: i64, cpu: f64) -> Value {
        json!({
            "time": time,
            "cpu": cpu,
            "gpu": 10,
            "memory": 40,
            "disk": 70,
            "memoryUsed": 8,
            "memoryTotal": 16,
            "diskUsed": 70,
            "diskTotal": 100,
            "cores": 10,
            "power": 28.4,
            "temperature": 64.2,
        })
    }

    fn machine(id: &str, label: &str) -> Value {
        json!({
            "id": id,
            "label": label,
            "platform": "darwin",
            "version": "2.6.6",
            "cores": 10,
        })
    }

    fn payload(machine: Value, sample: Value) -> Value {
        json!({ "machine": machine, "sample": sample })
    }

    fn request(method: &str, target: &str, body: Value) -> Request {
        Request {
            method: method.to_string(),
            target: target.to_string(),
            body: serde_json::to_vec(&body).unwrap_or_default(),
        }
    }

    fn response_json(response: Response) -> Value {
        serde_json::from_str(&response.body).unwrap_or(Value::Null)
    }

    #[test]
    fn records_samples_and_serves_live_values() {
        let store = Arc::new(Mutex::new(Store::open(":memory:", 7, 1800).unwrap()));
        let time = now_ms();
        let recorded = handle_request(
            &store,
            &request(
                "POST",
                "/sample",
                payload(machine("m1", "workstation"), sample(time, 25.0)),
            ),
        );
        assert_eq!(recorded.status, 200);
        let live = response_json(handle_request(
            &store,
            &Request {
                method: "GET".to_string(),
                target: "/live".to_string(),
                body: Vec::new(),
            },
        ));
        let machines = live["machines"].as_array().unwrap();
        assert_eq!(machines.len(), 1);
        assert_eq!(machines[0]["id"], "m1");
        assert_eq!(machines[0]["label"], "workstation");
        assert_eq!(machines[0]["latest"]["cpu"], 25.0);
        assert_eq!(machines[0]["latest"]["gpu"], 10.0);
        assert_eq!(machines[0]["latest"]["power"], 28.4);
        assert_eq!(machines[0]["latest"]["temperature"], 64.2);
    }

    #[test]
    fn averages_samples_inside_each_minute_and_keeps_recent_raw_points() {
        let store = Arc::new(Mutex::new(Store::open(":memory:", 7, 1).unwrap()));
        let base = (now_ms() / MINUTE) * MINUTE;
        let older = base - 10 * MINUTE;
        {
            let mut guard = store.lock().unwrap();
            guard
                .record(&payload(machine("m1", "m1"), sample(older + 1000, 10.0)))
                .unwrap();
            guard
                .record(&payload(machine("m1", "m1"), sample(older + 2000, 30.0)))
                .unwrap();
            guard
                .record(&payload(machine("m1", "m1"), sample(now_ms(), 50.0)))
                .unwrap();
        }
        let history = response_json(handle_request(
            &store,
            &Request {
                method: "GET".to_string(),
                target: "/history?minutes=15".to_string(),
                body: Vec::new(),
            },
        ));
        let points = history["machines"][0]["samples"].as_array().unwrap();
        let saved = points.iter().find(|point| point["time"] == older).unwrap();
        assert!((saved["cpu"].as_f64().unwrap() - 20.0).abs() < 1e-6);
        assert_eq!(points.last().unwrap()["cpu"], 50.0);
    }

    #[test]
    fn validates_payloads_and_prunes_old_minutes() {
        let store = Arc::new(Mutex::new(Store::open(":memory:", 1, 1800).unwrap()));
        let invalid = handle_request(
            &store,
            &Request {
                method: "POST".to_string(),
                target: "/sample".to_string(),
                body: br#"{"machine":{"id":"m1"},"sample":{"time":"bad"}}"#.to_vec(),
            },
        );
        assert_eq!(invalid.status, 400);
        let old = now_ms() - 8 * DAY;
        {
            let mut guard = store.lock().unwrap();
            guard
                .record(&payload(machine("m1", "m1"), sample(old, 10.0)))
                .unwrap();
            guard.prune(now_ms()).unwrap();
        }
        let history = response_json(handle_request(
            &store,
            &Request {
                method: "GET".to_string(),
                target: "/history?minutes=10080".to_string(),
                body: Vec::new(),
            },
        ));
        assert!(history["machines"][0]["samples"]
            .as_array()
            .unwrap()
            .is_empty());
        let health = response_json(handle_request(
            &store,
            &Request {
                method: "GET".to_string(),
                target: "/health".to_string(),
                body: Vec::new(),
            },
        ));
        assert_eq!(health, json!({ "ok": true, "machines": 1 }));
    }

    #[test]
    fn compacts_long_histories() {
        let samples = (0..10)
            .map(|index| Point {
                time: index,
                cpu: index as f64,
                gpu: 0.0,
                memory: 0.0,
                disk: 0.0,
            })
            .collect();
        let compacted = compact_points(samples, 5);
        assert_eq!(compacted.len(), 5);
        assert_eq!(compacted[0].cpu, 0.5);
        assert_eq!(compacted[4].cpu, 8.5);
    }
}
