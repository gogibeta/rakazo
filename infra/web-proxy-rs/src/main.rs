mod extract;

use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Empty, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{HeaderName, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode, Uri};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use std::convert::Infallible;
use std::env;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use tokio::fs;
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};

type RespBody = BoxBody<Bytes, hyper::Error>;

#[derive(Clone)]
struct Config {
    dist_dir: PathBuf,
    archive_assets_dir: PathBuf,
    api_host: String,
    api_port: u16,
    screen_secret: String,
    desktop_stack_token: String,
    image_tag: String,
    csp_header: String,
}

#[derive(Deserialize)]
struct ScreenTarget {
    hostname: String,
    port: u16,
    path: String,
}

fn full_body(data: impl Into<Bytes>) -> RespBody {
    Full::new(data.into())
        .map_err(|never| match never {})
        .boxed()
}

fn empty_body() -> RespBody {
    Empty::<Bytes>::new()
        .map_err(|never| match never {})
        .boxed()
}

fn parse_host_port(raw: &str, default_host: &str, default_port: u16) -> (String, u16) {
    let stripped = raw
        .trim()
        .strip_prefix("http://")
        .or_else(|| raw.trim().strip_prefix("https://"))
        .unwrap_or(raw.trim())
        .split('/')
        .next()
        .unwrap_or("");
    if let Some((h, p)) = stripped.rsplit_once(':') {
        if let Ok(port) = p.parse::<u16>() {
            return (h.to_string(), port);
        }
    }
    if stripped.is_empty() {
        (default_host.to_string(), default_port)
    } else {
        (stripped.to_string(), default_port)
    }
}

fn content_type_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "webmanifest" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "wasm" => "application/wasm",
        "txt" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn safe_join(base: &Path, req_path: &str) -> Option<PathBuf> {
    let rel = req_path.trim_start_matches('/');
    let mut out = base.to_path_buf();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(out)
}

fn apply_security_headers(resp: &mut Response<RespBody>, pathname: &str, csp: &str) {
    let headers = resp.headers_mut();
    headers.insert(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("SAMEORIGIN"),
    );
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    if !csp.is_empty() {
        if let Ok(v) = HeaderValue::from_str(csp) {
            headers.insert(HeaderName::from_static("content-security-policy"), v);
        }
    }
    if pathname.starts_with("/p/") {
        headers.insert(
            HeaderName::from_static("x-robots-tag"),
            HeaderValue::from_static("noindex, nofollow"),
        );
        headers.insert(
            HeaderName::from_static("referrer-policy"),
            HeaderValue::from_static("no-referrer"),
        );
    }
}

async fn serve_file(
    file_path: &Path,
    accept_encoding: &str,
    method: &Method,
    immutable: bool,
) -> Option<Response<RespBody>> {
    // Prefer precompressed .br, then .gz, then raw file (zero runtime compression CPU).
    let is_regular_file = |m: std::fs::Metadata| m.file_type().is_file();
    let (chosen_path, encoding): (PathBuf, Option<&'static str>) = if accept_encoding.contains("br")
    {
        let br = PathBuf::from(format!("{}.br", file_path.display()));
        if fs::symlink_metadata(&br).await.map(is_regular_file).unwrap_or(false) {
            (br, Some("br"))
        } else if accept_encoding.contains("gzip") {
            let gz = PathBuf::from(format!("{}.gz", file_path.display()));
            if fs::symlink_metadata(&gz).await.map(is_regular_file).unwrap_or(false) {
                (gz, Some("gzip"))
            } else {
                (file_path.to_path_buf(), None)
            }
        } else {
            (file_path.to_path_buf(), None)
        }
    } else if accept_encoding.contains("gzip") {
        let gz = PathBuf::from(format!("{}.gz", file_path.display()));
        if fs::symlink_metadata(&gz).await.map(is_regular_file).unwrap_or(false) {
            (gz, Some("gzip"))
        } else {
            (file_path.to_path_buf(), None)
        }
    } else {
        (file_path.to_path_buf(), None)
    };

    let meta = fs::symlink_metadata(&chosen_path).await.ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let data = if *method == Method::HEAD {
        Bytes::new()
    } else {
        Bytes::from(fs::read(&chosen_path).await.ok()?)
    };

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header("content-type", content_type_for(file_path))
        .header("content-length", meta.len().to_string())
        .header(
            "cache-control",
            if immutable {
                "public, max-age=31536000, immutable"
            } else {
                "no-cache"
            },
        )
        .header("vary", "Accept-Encoding");

    if let Some(enc) = encoding {
        builder = builder.header("content-encoding", enc);
    }
    let body = if *method == Method::HEAD {
        empty_body()
    } else {
        full_body(data)
    };
    builder.body(body).ok()
}

fn is_upgrade_request(req: &Request<Incoming>) -> bool {
    req.headers().contains_key(hyper::header::UPGRADE)
}

async fn proxy_http_or_ws(
    mut req: Request<Incoming>,
    upstream_host: &str,
    upstream_port: u16,
    override_path: Option<String>,
) -> Response<RespBody> {
    let addr = format!("{upstream_host}:{upstream_port}");
    let stream = match tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(&addr)).await {
        Ok(Ok(s)) => s,
        _ => {
            return Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(full_body("Upstream unavailable"))
                .unwrap();
        }
    };

    if let Some(new_path) = override_path {
        if let Ok(uri) = new_path.parse::<Uri>() {
            *req.uri_mut() = uri;
        }
    }

    let wants_upgrade = is_upgrade_request(&req);
    let client_upgrade = if wants_upgrade {
        Some(hyper::upgrade::on(&mut req))
    } else {
        None
    };

    let io = TokioIo::new(stream);
    let (mut sender, conn) = match hyper::client::conn::http1::handshake(io).await {
        Ok(pair) => pair,
        Err(_) => {
            return Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(full_body("Upstream handshake failed"))
                .unwrap();
        }
    };

    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });

    if let Ok(hv) = HeaderValue::from_str(&addr) {
        req.headers_mut().insert(hyper::header::HOST, hv);
    }

    let mut upstream_resp = match sender.send_request(req).await {
        Ok(r) => r,
        Err(_) => {
            return Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(full_body("Upstream request failed"))
                .unwrap();
        }
    };

    if wants_upgrade && upstream_resp.status() == StatusCode::SWITCHING_PROTOCOLS {
        let server_upgrade = hyper::upgrade::on(&mut upstream_resp);
        if let Some(client_up) = client_upgrade {
            tokio::spawn(async move {
                if let (Ok(c_io), Ok(s_io)) = tokio::join!(client_up, server_upgrade) {
                    let mut c = TokioIo::new(c_io);
                    let mut s = TokioIo::new(s_io);
                    let _ = tokio::io::copy_bidirectional(&mut c, &mut s).await;
                }
            });
        }
        let mut resp_builder = Response::builder().status(upstream_resp.status());
        for (k, v) in upstream_resp.headers() {
            resp_builder = resp_builder.header(k, v);
        }
        return resp_builder.body(empty_body()).unwrap();
    }

    let (parts, body) = upstream_resp.into_parts();
    Response::from_parts(parts, body.boxed())
}

async fn resolve_novnc_target(cfg: &Config, novnc_path: &str) -> Option<ScreenTarget> {
    if cfg.screen_secret.is_empty() || !novnc_path.starts_with("/novnc/session/") {
        return None;
    }
    let addr = format!("{}:{}", cfg.api_host, cfg.api_port);
    let stream = tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(&addr)).await.ok()?.ok()?;
    let io = TokioIo::new(stream);
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io).await.ok()?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let payload = serde_json::json!({ "path": novnc_path }).to_string();
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/internal/screen-target")
        .header("host", &addr)
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {}", cfg.screen_secret))
        .body(Full::new(Bytes::from(payload)))
        .ok()?;
    let resp = sender.send_request(req).await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = resp.into_body().collect().await.ok()?.to_bytes();
    serde_json::from_slice::<ScreenTarget>(&bytes).ok()
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

const MAX_EXTRACT_BODY_BYTES: usize = 5 * 1024 * 1024;

async fn handle_extract_html(req: Request<Incoming>) -> Response<RespBody> {
    if req.method() != Method::POST {
        return Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .body(empty_body())
            .unwrap();
    }
    let collected = match Limited::new(req.into_body(), MAX_EXTRACT_BODY_BYTES)
        .collect()
        .await
    {
        Ok(c) => c.to_bytes(),
        Err(_) => {
            return Response::builder()
                .status(StatusCode::PAYLOAD_TOO_LARGE)
                .header("content-type", "application/json; charset=utf-8")
                .body(full_body(r#"{"error":"payload too large"}"#))
                .unwrap();
        }
    };
    let parsed: extract::ExtractRequest = match serde_json::from_slice(&collected) {
        Ok(req) => req,
        Err(_) => {
            return Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .header("content-type", "application/json; charset=utf-8")
                .body(full_body(r#"{"error":"invalid json payload"}"#))
                .unwrap();
        }
    };
    let mode = parsed.mode;
    let html = parsed.html;
    let result = match tokio::task::spawn_blocking(move || extract::extract_html(&html, mode)).await {
        Ok(res) => res,
        Err(_) => {
            return Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .header("content-type", "application/json; charset=utf-8")
                .body(full_body(r#"{"error":"extraction failed"}"#))
                .unwrap();
        }
    };
    let body = serde_json::to_string(&result).unwrap_or_else(|_| r#"{"title":"Untitled","text":""}"#.to_string());
    Response::builder()
        .status(StatusCode::OK)
        .header("cache-control", "no-store")
        .header("content-type", "application/json; charset=utf-8")
        .body(full_body(body))
        .unwrap()
}

async fn handle_request(
    req: Request<Incoming>,
    cfg: Arc<Config>,
) -> Result<Response<RespBody>, Infallible> {
    let raw_uri = req.uri().path_and_query().map(|pq| pq.as_str()).unwrap_or("/");
    let pathname = req.uri().path().to_string();

    // 1. Desktop stack probe
    if pathname == "/.well-known/rakazo-desktop-stack" {
        let supplied = req
            .headers()
            .get("x-rakazo-desktop-stack-token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if cfg.desktop_stack_token.is_empty() || !ct_eq(supplied.as_bytes(), cfg.desktop_stack_token.as_bytes()) {
            return Ok(Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(full_body("Not found"))
                .unwrap());
        }
        let body = serde_json::json!({ "ok": true, "imageTag": cfg.image_tag }).to_string();
        return Ok(Response::builder()
            .status(StatusCode::OK)
            .header("cache-control", "no-store")
            .header("content-type", "application/json; charset=utf-8")
            .body(full_body(body))
            .unwrap());
    }

    // 1b. Native Rust HTML text/article extractor (offloads jsdom/Readability from Node)
    if pathname == "/internal/extract-html" {
        return Ok(handle_extract_html(req).await);
    }

    // 2. Reverse proxy /api, /rpc, /health to API container (HTTP + WebSocket)
    if pathname == "/health"
        || pathname.starts_with("/api/")
        || pathname == "/api"
        || pathname.starts_with("/rpc/")
        || pathname == "/rpc"
    {
        return Ok(proxy_http_or_ws(req, &cfg.api_host, cfg.api_port, None).await);
    }

    // 3. /novnc/ screen proxy
    let collapsed = if pathname.starts_with("//novnc/") {
        raw_uri.replacen("//novnc/", "/novnc/", 1)
    } else {
        raw_uri.to_string()
    };
    if collapsed.starts_with("/novnc/") {
        if let Some(target) = resolve_novnc_target(&cfg, &collapsed).await {
            return Ok(
                proxy_http_or_ws(req, &target.hostname, target.port, Some(target.path)).await,
            );
        }
        return Ok(Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(full_body("Screen unavailable"))
            .unwrap());
    }

    // 4. Static files from dist/ (with precompressed .br/.gz) + asset-archive fallback
    let method = req.method().clone();
    if method != Method::GET && method != Method::HEAD {
        return Ok(Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .body(empty_body())
            .unwrap());
    }

    let accept_encoding = req
        .headers()
        .get(hyper::header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let is_asset = pathname.starts_with("/assets/");
    if let Some(candidate) = safe_join(&cfg.dist_dir, &pathname) {
        if let Some(mut resp) = serve_file(&candidate, &accept_encoding, &method, is_asset).await {
            apply_security_headers(&mut resp, &pathname, &cfg.csp_header);
            return Ok(resp);
        }
    }

    // Fallback for previously deployed hashed assets so open tabs keep working during rollouts
    if is_asset {
        let asset_name = pathname.trim_start_matches("/assets/");
        if let Some(archived) = safe_join(&cfg.archive_assets_dir, asset_name) {
            if let Some(mut resp) = serve_file(&archived, &accept_encoding, &method, true).await {
                apply_security_headers(&mut resp, &pathname, &cfg.csp_header);
                return Ok(resp);
            }
        }
        return Ok(Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header("cache-control", "no-store")
            .body(full_body("Asset not found"))
            .unwrap());
    }

    // 5. SPA index.html fallback
    let index_path = cfg.dist_dir.join("index.html");
    if let Some(mut resp) = serve_file(&index_path, &accept_encoding, &method, false).await {
        apply_security_headers(&mut resp, &pathname, &cfg.csp_header);
        return Ok(resp);
    }

    Ok(Response::builder()
        .status(StatusCode::NOT_FOUND)
        .body(full_body("Not found"))
        .unwrap())
}

#[tokio::main]
async fn main() {
    let port: u16 = env::var("WEB_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(5173);
    let dist_dir = PathBuf::from(env::var("WEB_DIST_DIR").unwrap_or_else(|_| "/app/apps/web/dist".into()));
    let archive_assets_dir = PathBuf::from(
        env::var("WEB_ARCHIVE_ASSETS_DIR")
            .unwrap_or_else(|_| "/app/apps/web/asset-archive/assets".into()),
    );
    let api_target = env::var("API_PROXY_TARGET").unwrap_or_else(|_| "http://api:3100".into());
    let (api_host, api_port) = parse_host_port(&api_target, "api", 3100);
    let screen_secret = env::var("SCREEN_PROXY_SECRET")
        .or_else(|_| env::var("SANDBOX_SUPERVISOR_TOKEN"))
        .or_else(|_| env::var("BETTER_AUTH_SECRET"))
        .unwrap_or_default();
    let desktop_stack_token = env::var("RAKAZO_DESKTOP_STACK_TOKEN").unwrap_or_default();
    let image_tag = env::var("RAKAZO_IMAGE_TAG").unwrap_or_else(|_| "edge".into());
    let csp_header = env::var("RAKAZO_WEB_CSP").unwrap_or_else(|_| {
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'".into()
    });

    // Archive current hashed assets so open tabs survive future rollouts
    if let Ok(mut entries) = fs::read_dir(dist_dir.join("assets")).await {
        let _ = fs::create_dir_all(&archive_assets_dir).await;
        while let Ok(Some(entry)) = entries.next_entry().await {
            let src = entry.path();
            if let Some(name) = src.file_name() {
                let dst = archive_assets_dir.join(name);
                if !dst.exists() {
                    let _ = fs::copy(&src, &dst).await;
                }
            }
        }
    }

    let cfg = Arc::new(Config {
        dist_dir,
        archive_assets_dir,
        api_host,
        api_port,
        screen_secret,
        desktop_stack_token,
        image_tag,
        csp_header,
    });

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = TcpListener::bind(addr)
        .await
        .expect("failed to bind rakazo-web-proxy");
    eprintln!("rakazo-web-proxy (Rust) listening on http://{addr}");

    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        let cfg = Arc::clone(&cfg);
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let _ = http1::Builder::new()
                .serve_connection(io, service_fn(move |req| handle_request(req, Arc::clone(&cfg))))
                .with_upgrades()
                .await;
        });
    }
}
