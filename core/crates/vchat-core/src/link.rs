//! Link previews, made by the sender: their device fetches the page and
//! puts a small card (title, description, site, a little image) inside the
//! encrypted message. The server never sees the link, and the people it's
//! sent to don't touch the site until they tap it.
//!
//! Only `http(s)` links; pages up to 1 MB are read (the `<head>` is near
//! the top), images up to 2 MB (the app shrinks them before sending).

#[cfg(not(target_arch = "wasm32"))]
use crate::error::{Error, Result};
use serde::{Deserialize, Serialize};
#[cfg(not(target_arch = "wasm32"))]
use std::io::Read;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;

#[cfg(not(target_arch = "wasm32"))]
const MAX_PAGE: u64 = 1024 * 1024;
#[cfg(not(target_arch = "wasm32"))]
const MAX_IMAGE: u64 = 2 * 1024 * 1024;
/// What a card in a message may hold (the sender's app keeps under these).
pub const MAX_TITLE: usize = 300;
pub const MAX_DESCRIPTION: usize = 600;
pub const MAX_CARD_IMAGE: usize = 96 * 1024;

/// A link's card, as it travels in a message.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LinkPreview {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// The site's name, or its host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    /// A small JPEG, base64 (re-encoded by the sender: no metadata).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

impl LinkPreview {
    /// Trim what a sender (or a peer) put in a card to the limits; `None`
    /// if it isn't a web link at all.
    pub fn checked(mut self) -> Option<Self> {
        if !is_web_url(&self.url) || self.url.len() > 4096 {
            return None;
        }
        self.title = self.title.map(|t| clip(&t, MAX_TITLE)).filter(|t| !t.is_empty());
        self.description = self.description.map(|t| clip(&t, MAX_DESCRIPTION)).filter(|t| !t.is_empty());
        self.site = self.site.map(|t| clip(&t, 100)).filter(|t| !t.is_empty());
        self.image = self.image.filter(|i| i.len() <= MAX_CARD_IMAGE * 4 / 3 + 4);
        (self.title.is_some() || self.description.is_some()).then_some(self)
    }
}

/// What the sender's device found at a link: the card's text, and the raw
/// image for the app to shrink.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Page {
    pub url: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub site: Option<String>,
    /// Base64 of the image as served, and its type.
    pub image: Option<String>,
    pub image_type: Option<String>,
}

pub fn is_web_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://")) && !url.chars().any(char::is_whitespace)
}

/// Fetch a page and read its card. Errors when there's nothing to show.
/// Not in a browser, which can't read other sites' pages.
#[cfg(not(target_arch = "wasm32"))]
pub fn fetch(url: &str) -> Result<Page> {
    if !is_web_url(url) {
        return Err(Error::Network("not a web link".into()));
    }
    let http = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::limited(5))
        // Sites give their Open Graph tags (and a light page) to the
        // previewers they know; Signal sends the same.
        .user_agent("WhatsApp/2.23.20.0")
        .build()
        .map_err(|e| Error::Network(e.to_string()))?;
    let response = http
        .get(url)
        .header("Accept", "text/html,application/xhtml+xml")
        .send()
        .map_err(|e| Error::Network(e.to_string()))?;
    if !response.status().is_success() {
        return Err(Error::Network(format!("the page said {}", response.status())));
    }
    let final_url = response.url().to_string();
    let kind = header(&response, "content-type");
    if !kind.contains("html") {
        return Err(Error::Network("not a web page".into()));
    }
    let mut html = Vec::new();
    response
        .take(MAX_PAGE)
        .read_to_end(&mut html)
        .map_err(|e| Error::Network(e.to_string()))?;
    let mut page = parse(&String::from_utf8_lossy(&html), &final_url);
    page.url = url.to_string();
    if page.title.is_none() && page.description.is_none() {
        return Err(Error::Network("nothing to preview".into()));
    }
    if let Some(image_url) = page.image.take() {
        if let Ok(image) = http.get(&image_url).send() {
            let kind = header(&image, "content-type");
            let small = image.content_length().is_none_or(|n| n <= MAX_IMAGE);
            if image.status().is_success() && small && kind.starts_with("image/") && !kind.contains("svg") {
                let mut bytes = Vec::new();
                if image.take(MAX_IMAGE).read_to_end(&mut bytes).is_ok() && !bytes.is_empty() {
                    use base64::Engine as _;
                    page.image = Some(base64::engine::general_purpose::STANDARD.encode(&bytes));
                    page.image_type = Some(kind);
                }
            }
        }
    }
    Ok(page)
}

#[cfg(not(target_arch = "wasm32"))]
fn header(response: &reqwest::blocking::Response, name: &str) -> String {
    response
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

/// The card from a page's HTML: Open Graph / Twitter tags, else `<title>`
/// and the description meta. `image` is the image's absolute URL.
pub fn parse(html: &str, base: &str) -> Page {
    let mut meta: Vec<(String, String)> = Vec::new();
    let lower = html.to_ascii_lowercase();
    let mut at = 0;
    while let Some(found) = lower[at..].find("<meta") {
        let start = at + found;
        let Some(end) = lower[start..].find('>') else { break };
        let tag = &html[start..start + end];
        let attrs = attributes(tag);
        let key = attrs
            .iter()
            .find(|(k, _)| k == "property" || k == "name")
            .map(|(_, v)| v.to_ascii_lowercase());
        let content = attrs.iter().find(|(k, _)| k == "content").map(|(_, v)| v.clone());
        if let (Some(key), Some(content)) = (key, content) {
            meta.push((key, decode_entities(&content)));
        }
        at = start + end;
        // The body has nothing we need.
        if lower[at..].starts_with("></head") {
            break;
        }
    }
    let get = |keys: &[&str]| {
        keys.iter().find_map(|k| {
            meta.iter()
                .find(|(key, value)| key == k && !value.trim().is_empty())
                .map(|(_, v)| collapse(v))
        })
    };
    let title_tag = lower.find("<title").and_then(|start| {
        let open = start + lower[start..].find('>')? + 1;
        let close = open + lower[open..].find("</title")?;
        Some(collapse(&decode_entities(&html[open..close])))
    });
    let host = base
        .split("://")
        .nth(1)
        .and_then(|rest| rest.split(['/', '?', '#']).next())
        .map(|h| h.trim_start_matches("www.").to_string());
    Page {
        url: base.to_string(),
        title: get(&["og:title", "twitter:title"]).or(title_tag).filter(|t| !t.is_empty()),
        description: get(&["og:description", "twitter:description", "description"]),
        site: get(&["og:site_name"]).or(host),
        image: get(&["og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"])
            .and_then(|src| absolute(&src, base)),
        image_type: None,
    }
}

/// `name="value"` pairs in a tag (quoted with " or ', or bare).
fn attributes(tag: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let chars: Vec<char> = tag.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && !chars[i].is_ascii_alphabetic() {
            i += 1;
        }
        let start = i;
        while i < chars.len() && (chars[i].is_ascii_alphanumeric() || matches!(chars[i], '-' | ':' | '_')) {
            i += 1;
        }
        let name: String = chars[start..i].iter().collect::<String>().to_ascii_lowercase();
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i < chars.len() && chars[i] == '=' {
            i += 1;
            while i < chars.len() && chars[i].is_whitespace() {
                i += 1;
            }
            let value = if i < chars.len() && (chars[i] == '"' || chars[i] == '\'') {
                let quote = chars[i];
                i += 1;
                let start = i;
                while i < chars.len() && chars[i] != quote {
                    i += 1;
                }
                let value: String = chars[start..i].iter().collect();
                i += 1;
                value
            } else {
                let start = i;
                while i < chars.len() && !chars[i].is_whitespace() && chars[i] != '/' {
                    i += 1;
                }
                chars[start..i].iter().collect()
            };
            if !name.is_empty() {
                out.push((name, value));
            }
        } else if name.is_empty() {
            i += 1;
        }
    }
    out
}

fn absolute(src: &str, base: &str) -> Option<String> {
    let src = src.trim();
    if is_web_url(src) {
        return Some(src.to_string());
    }
    let (scheme, rest) = base.split_once("://")?;
    let origin = format!("{scheme}://{}", rest.split(['/', '?', '#']).next()?);
    if let Some(path) = src.strip_prefix("//") {
        Some(format!("{scheme}://{path}"))
    } else if src.starts_with('/') {
        Some(format!("{origin}{src}"))
    } else if !src.is_empty() && !src.contains(':') {
        let dir = match rest.find('/') {
            Some(slash) => {
                let path = &rest[slash..];
                let path = path.split(['?', '#']).next().unwrap_or("/");
                &path[..=path.rfind('/').unwrap_or(0)]
            }
            None => "/",
        };
        Some(format!("{origin}{dir}{src}"))
    } else {
        None
    }
}

fn decode_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        let Some(semi) = rest[..rest.len().min(12)].find(';') else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let entity = &rest[1..semi];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" | "#39" => Some('\''),
            "nbsp" => Some(' '),
            _ => entity
                .strip_prefix("#x")
                .or_else(|| entity.strip_prefix("#X"))
                .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                .or_else(|| entity.strip_prefix('#').and_then(|n| n.parse().ok()))
                .and_then(char::from_u32),
        };
        match decoded {
            Some(c) => {
                out.push(c);
                rest = &rest[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clip(text: &str, max: usize) -> String {
    let text = collapse(text);
    if text.chars().count() <= max {
        return text;
    }
    let mut clipped: String = text.chars().take(max - 1).collect();
    clipped.push('…');
    clipped
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_graph_wins() {
        let html = r#"<html><head><title>Fallback</title>
            <meta property="og:title" content="Tom &amp; Jerry&#39;s &quot;Big&quot; Day">
            <meta name='description' content='plain description'>
            <meta property="og:description" content="The   og
              description">
            <meta property=og:site_name content=Example>
            <meta property="og:image" content="/img/card.jpg" />
            </head><body><meta property="og:title" content="not this"></body></html>"#;
        let page = parse(html, "https://www.example.com/a/b?c=1");
        assert_eq!(page.title.as_deref(), Some("Tom & Jerry's \"Big\" Day"));
        assert_eq!(page.description.as_deref(), Some("The og description"));
        assert_eq!(page.site.as_deref(), Some("Example"));
        assert_eq!(page.image.as_deref(), Some("https://www.example.com/img/card.jpg"));
    }

    #[test]
    fn falls_back_to_title_and_host() {
        let page = parse("<head><TITLE> Hello\n world </TITLE></head>", "https://www.example.org/x");
        assert_eq!(page.title.as_deref(), Some("Hello world"));
        assert_eq!(page.site.as_deref(), Some("example.org"));
        assert_eq!(page.description, None);
        assert_eq!(page.image, None);
    }

    #[test]
    fn image_urls() {
        assert_eq!(absolute("//cdn.x/i.png", "https://a.b/c").as_deref(), Some("https://cdn.x/i.png"));
        assert_eq!(absolute("i.png", "https://a.b/c/d.html?q").as_deref(), Some("https://a.b/c/i.png"));
        assert_eq!(absolute("i.png", "https://a.b").as_deref(), Some("https://a.b/i.png"));
        assert_eq!(absolute("javascript:alert(1)", "https://a.b"), None);
        assert_eq!(absolute("data:image/png;base64,xx", "https://a.b"), None);
    }

    #[test]
    fn cards_are_checked() {
        let card = |url: &str| LinkPreview {
            url: url.into(),
            title: Some("x".repeat(1000)),
            description: Some("  ".into()),
            site: None,
            image: None,
        };
        let ok = card("https://a.b").checked().unwrap();
        assert_eq!(ok.title.unwrap().chars().count(), MAX_TITLE);
        assert_eq!(ok.description, None);
        assert!(card("javascript:alert(1)").checked().is_none());
        assert!(card("https://a.b/with space").checked().is_none());
    }
}
