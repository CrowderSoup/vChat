//! HTTP, blocking on every platform, so the protocol code in
//! [`crate::client`] is the same everywhere.
//!
//! Phones and computers use reqwest. In a browser the core runs in a
//! dedicated Web Worker, where a *synchronous* XMLHttpRequest is allowed: it
//! holds up that worker, never the page.

use crate::error::{Error, Result};
use std::time::Duration;

pub const TIMEOUT: Duration = Duration::from_secs(30);
/// Photos.
pub const LONG_TIMEOUT: Duration = Duration::from_secs(120);

pub struct Request<'a> {
    pub method: &'static str,
    pub url: &'a str,
    pub bearer: Option<&'a str>,
    /// Content type and bytes.
    pub body: Option<(&'static str, Vec<u8>)>,
    pub timeout: Duration,
}

pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
}

impl Response {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod imp {
    use super::*;

    /// Cheap to clone (the connection pool is shared).
    #[derive(Clone)]
    pub struct Http(reqwest::blocking::Client);

    fn network(e: reqwest::Error) -> Error {
        Error::Network(e.to_string())
    }

    impl Http {
        pub fn new() -> Result<Self> {
            reqwest::blocking::Client::builder()
                .user_agent(concat!("vChat-core/", env!("CARGO_PKG_VERSION")))
                .connect_timeout(Duration::from_secs(10))
                .build()
                .map(Self)
                .map_err(network)
        }

        pub fn send(&self, request: Request) -> Result<Response> {
            let method = reqwest::Method::from_bytes(request.method.as_bytes()).expect("a valid method");
            let mut builder = self.0.request(method, request.url).timeout(request.timeout);
            if let Some(token) = request.bearer {
                builder = builder.bearer_auth(token);
            }
            if let Some((kind, bytes)) = request.body {
                builder = builder.header("Content-Type", kind).body(bytes);
            }
            let response = builder.send().map_err(network)?;
            Ok(Response {
                status: response.status().as_u16(),
                body: response.bytes().map_err(network)?.to_vec(),
            })
        }
    }
}

#[cfg(target_arch = "wasm32")]
mod imp {
    use super::*;
    use wasm_bindgen::JsValue;
    use web_sys::{XmlHttpRequest, XmlHttpRequestResponseType};

    #[derive(Clone)]
    pub struct Http;

    fn network(e: JsValue) -> Error {
        // The browser only says "failed to load"; never include the URL
        // (photo URLs are signed).
        let name = js_sys::Reflect::get(&e, &"name".into()).ok().and_then(|n| n.as_string());
        Error::Network(name.unwrap_or_else(|| "the request failed".into()))
    }

    impl Http {
        pub fn new() -> Result<Self> {
            Ok(Self)
        }

        pub fn send(&self, request: Request) -> Result<Response> {
            let xhr = XmlHttpRequest::new().map_err(network)?;
            xhr.open_with_async(request.method, request.url, false).map_err(network)?;
            xhr.set_response_type(XmlHttpRequestResponseType::Arraybuffer);
            xhr.set_timeout(request.timeout.as_millis() as u32);
            if let Some(token) = request.bearer {
                xhr.set_request_header("Authorization", &format!("Bearer {token}")).map_err(network)?;
            }
            match request.body {
                Some((kind, bytes)) => {
                    xhr.set_request_header("Content-Type", kind).map_err(network)?;
                    let bytes = js_sys::Uint8Array::from(bytes.as_slice());
                    xhr.send_with_opt_buffer_source(Some(&bytes)).map_err(network)?;
                }
                None => xhr.send().map_err(network)?,
            }
            let status = xhr.status().map_err(network)?;
            if status == 0 {
                return Err(Error::Network("the request failed".into()));
            }
            let body = xhr.response().map_err(network)?;
            Ok(Response {
                status,
                body: js_sys::Uint8Array::new(&body).to_vec(),
            })
        }
    }
}

pub use imp::Http;
