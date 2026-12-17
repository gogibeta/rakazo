//! Linear-time O(N) HTML-to-text and article extractor for `rakazo-web-proxy`.
//!
//! Offloads heavy `jsdom` + Readability parsing off the Node.js event loop so large
//! pages never spike V8 heap or stall `api`/`worker`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExtractMode {
    Article,
    Plain,
}

impl Default for ExtractMode {
    fn default() -> Self {
        Self::Article
    }
}

#[derive(Debug, Deserialize)]
pub struct ExtractRequest {
    pub html: String,
    #[serde(default)]
    pub mode: ExtractMode,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ExtractResponse {
    pub title: String,
    pub text: String,
}

pub fn extract_html(html: &str, mode: ExtractMode) -> ExtractResponse {
    let title = extract_title(html);
    let body_slice = if mode == ExtractMode::Article {
        focus_article_region(html).unwrap_or(html)
    } else {
        html
    };
    let raw_text = html_to_text(body_slice, mode);
    ExtractResponse {
        title: if title.is_empty() {
            "Untitled".to_string()
        } else {
            title
        },
        text: normalize_article_text(&raw_text),
    }
}

fn extract_title(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let Some(open) = lower.find("<title") else {
        return String::new();
    };
    let Some(gt_rel) = lower[open..].find('>') else {
        return String::new();
    };
    let start = open + gt_rel + 1;
    let Some(close_rel) = lower[start..].find("</title>") else {
        return String::new();
    };
    normalize_whitespace(&decode_entities(&html[start..start + close_rel]))
}

/// When an `<article>` or `<main>` container exists with meaningful content, narrow extraction
/// to that region so navigation chrome and footers don't pollute article text.
fn focus_article_region(html: &str) -> Option<&str> {
    let lower = html.to_ascii_lowercase();
    for tag in ["article", "main"] {
        let open_pat = format!("<{tag}");
        let close_pat = format!("</{tag}>");
        let mut search_from = 0;
        while let Some(rel) = lower[search_from..].find(&open_pat) {
            let idx = search_from + rel;
            let after_name = idx + open_pat.len();
            let next_byte = lower.as_bytes().get(after_name).copied().unwrap_or(b' ');
            if next_byte != b'>' && !next_byte.is_ascii_whitespace() {
                search_from = after_name;
                continue;
            }
            let Some(gt_rel) = lower[after_name..].find('>') else {
                break;
            };
            let content_start = after_name + gt_rel + 1;
            let Some(close_rel) = lower[content_start..].find(&close_pat) else {
                break;
            };
            let candidate = &html[content_start..content_start + close_rel];
            if candidate.len() >= 120 {
                return Some(candidate);
            }
            search_from = content_start + close_rel + close_pat.len();
        }
    }
    None
}

fn is_skip_tag(tag: &str, mode: ExtractMode) -> bool {
    match tag {
        "head" | "script" | "style" | "template" | "noscript" | "svg" => true,
        "nav" | "footer" | "aside" if mode == ExtractMode::Article => true,
        _ => false,
    }
}

fn is_block_tag(tag: &str) -> bool {
    matches!(
        tag,
        "p" | "div"
            | "section"
            | "article"
            | "main"
            | "header"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "ul"
            | "ol"
            | "dl"
            | "dt"
            | "dd"
            | "table"
            | "caption"
            | "pre"
            | "blockquote"
            | "figure"
            | "figcaption"
            | "hr"
    )
}

fn html_to_text(html: &str, mode: ExtractMode) -> String {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len / 2);
    let mut i = 0;

    let mut skip_tag: Option<String> = None;
    let mut skip_depth: usize = 0;

    let mut active_link_href: Option<String> = None;
    let mut active_link_start: usize = 0;

    let mut in_table_row = false;
    let mut row_cell_count: usize = 0;

    while i < len {
        if bytes[i] == b'<' {
            // HTML comment <!-- ... -->
            if html[i..].starts_with("<!--") {
                if let Some(end) = html[i + 4..].find("-->") {
                    i += 4 + end + 3;
                } else {
                    break;
                }
                continue;
            }
            let Some(gt_rel) = find_tag_end(&html[i..]) else {
                // Unclosed '<', emit rest as text
                if skip_tag.is_none() {
                    out.push_str(&decode_entities(&html[i..]));
                }
                break;
            };
            let raw_tag = &html[i + 1..i + gt_rel];
            i += gt_rel + 1;

            let trimmed = raw_tag.trim();
            if trimmed.is_empty() || trimmed.starts_with('!') || trimmed.starts_with('?') {
                continue;
            }

            let is_closing = trimmed.starts_with('/');
            let self_closing = trimmed.ends_with('/');
            let body = trimmed.trim_start_matches('/').trim_end_matches('/').trim();
            let name_end = body
                .find(|c: char| c.is_ascii_whitespace() || c == '/')
                .unwrap_or(body.len());
            let tag_name = body[..name_end].to_ascii_lowercase();
            let attrs = &body[name_end..];

            if let Some(ref skipping) = skip_tag {
                if tag_name == *skipping {
                    if is_closing {
                        skip_depth = skip_depth.saturating_sub(1);
                        if skip_depth == 0 {
                            skip_tag = None;
                        }
                    } else if !self_closing {
                        skip_depth += 1;
                    }
                }
                continue;
            }

            if !is_closing && !self_closing && is_skip_tag(&tag_name, mode) {
                skip_tag = Some(tag_name);
                skip_depth = 1;
                continue;
            }

            match tag_name.as_str() {
                "br" => out.push('\n'),
                "li" if !is_closing => out.push_str("\n- "),
                "li" => out.push('\n'),
                "tr" if !is_closing => {
                    in_table_row = true;
                    row_cell_count = 0;
                    out.push('\n');
                }
                "tr" => {
                    in_table_row = false;
                    row_cell_count = 0;
                    out.push('\n');
                }
                "td" | "th" if !is_closing => {
                    if in_table_row && row_cell_count > 0 {
                        out.push_str(" | ");
                    }
                    row_cell_count += 1;
                }
                "a" if mode == ExtractMode::Article && !is_closing => {
                    if let Some(href) = extract_href(attrs) {
                        if href.starts_with("http://") || href.starts_with("https://") {
                            active_link_href = Some(href);
                            active_link_start = out.len();
                        }
                    }
                }
                "a" if mode == ExtractMode::Article && is_closing => {
                    if let Some(href) = active_link_href.take() {
                        let label = out[active_link_start..].trim();
                        if !label.is_empty() && label != href {
                            out.push_str(" (");
                            out.push_str(&href);
                            out.push(')');
                        }
                    }
                }
                t if is_block_tag(t) => out.push('\n'),
                _ => {}
            }
        } else {
            let next_lt = html[i..].find('<').map(|rel| i + rel).unwrap_or(len);
            if skip_tag.is_none() {
                out.push_str(&decode_entities(&html[i..next_lt]));
            }
            i = next_lt;
        }
    }

    out
}

/// Finds the closing `>` of a tag while respecting single- and double-quoted attribute values.
fn find_tag_end(s: &str) -> Option<usize> {
    let mut quote: Option<u8> = None;
    for (idx, b) in s.as_bytes().iter().enumerate().skip(1) {
        match quote {
            Some(q) if *b == q => quote = None,
            Some(_) => {}
            None if *b == b'"' || *b == b'\'' => quote = Some(*b),
            None if *b == b'>' => return Some(idx),
            None => {}
        }
    }
    None
}

fn extract_href(attrs: &str) -> Option<String> {
    let lower = attrs.to_ascii_lowercase();
    let idx = lower.find("href")?;
    let rest = attrs[idx + 4..].trim_start();
    let rest = rest.strip_prefix('=')?.trim_start();
    let raw = if let Some(inner) = rest.strip_prefix('"') {
        inner.split('"').next()?
    } else if let Some(inner) = rest.strip_prefix('\'') {
        inner.split('\'').next()?
    } else {
        rest.split_whitespace().next()?
    };
    let decoded = decode_entities(raw.trim());
    if decoded.is_empty() {
        None
    } else {
        Some(decoded)
    }
}

fn decode_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';') {
            if semi > 0 && semi <= 12 {
                let entity = &after[..semi];
                if let Some(decoded) = decode_single_entity(entity) {
                    out.push_str(&decoded);
                    rest = &after[semi + 1..];
                    continue;
                }
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

fn decode_single_entity(entity: &str) -> Option<String> {
    if let Some(hex) = entity.strip_prefix("#x").or_else(|| entity.strip_prefix("#X")) {
        let code = u32::from_str_radix(hex, 16).ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    if let Some(dec) = entity.strip_prefix('#') {
        let code = dec.parse::<u32>().ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    let s = match entity {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => " ",
        "mdash" => "\u{2014}",
        "ndash" => "\u{2013}",
        "hellip" => "\u{2026}",
        "copy" => "\u{00A9}",
        "reg" => "\u{00AE}",
        "trade" => "\u{2122}",
        "lsquo" => "\u{2018}",
        "rsquo" => "\u{2019}",
        "ldquo" => "\u{201C}",
        "rdquo" => "\u{201D}",
        _ => return None,
    };
    Some(s.to_string())
}

fn normalize_whitespace(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = true;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

fn normalize_article_text(s: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut blank_run = 0usize;
    for raw_line in s.replace("\r\n", "\n").split('\n') {
        let cleaned = normalize_whitespace(raw_line);
        if cleaned.is_empty() {
            blank_run += 1;
            if blank_run == 1 && !lines.is_empty() {
                lines.push(String::new());
            }
        } else {
            blank_run = 0;
            lines.push(cleaned);
        }
    }
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_title_strips_scripts_and_preserves_links() {
        let html = r#"<!doctype html>
        <html>
          <head>
            <title>Rakazo &amp; Rust Guide</title>
            <style>body { color: red; }</style>
            <script>alert("xss > 1");</script>
          </head>
          <body>
            <nav><a href="https://example.com/nav">Nav Link</a></nav>
            <article>
              <h1>Fast HTML Extraction</h1>
              <p>Read the <a href="https://example.com/docs">documentation</a> for details &mdash; it&#39;s fast.</p>
              <ul>
                <li>Zero jsdom overhead</li>
                <li>Linear O(N) parsing</li>
              </ul>
              <table>
                <tr><th>Metric</th><th>Value</th></tr>
                <tr><td>Speed</td><td>20x</td></tr>
              </table>
            </article>
            <footer>Copyright &copy; 2026</footer>
          </body>
        </html>"#;

        let res = extract_html(html, ExtractMode::Article);
        assert_eq!(res.title, "Rakazo & Rust Guide");
        assert!(!res.text.contains("alert"));
        assert!(!res.text.contains("color: red"));
        assert!(!res.text.contains("Nav Link"));
        assert!(!res.text.contains("Copyright"));
        assert!(res.text.contains("Fast HTML Extraction"));
        assert!(res.text.contains("documentation (https://example.com/docs)"));
        assert!(res.text.contains("- Zero jsdom overhead"));
        assert!(res.text.contains("Metric | Value"));
        assert!(res.text.contains("Speed | 20x"));
    }

    #[test]
    fn plain_mode_keeps_visible_text_without_link_expansion() {
        let html = r#"<html><head><title>Ignored</title><script>bad()</script></head>
        <body><p>Hello <a href="https://example.com">World</a><br>Line 2</p></body></html>"#;

        let res = extract_html(html, ExtractMode::Plain);
        assert_eq!(res.text, "Hello World\nLine 2");
    }

    #[test]
    fn handles_unclosed_tags_and_entities_linearly() {
        let html = "<p>5 &lt; 10 &amp; &#x41;&#66; <unclosed";
        let res = extract_html(html, ExtractMode::Plain);
        assert_eq!(res.title, "Untitled");
        assert!(res.text.contains("5 < 10 & AB"));
    }
}
