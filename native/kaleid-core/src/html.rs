use crate::error::{CoreError, CoreResult};
use crate::value::ScriptValue;
use ego_tree::NodeId;
use scraper::{ElementRef, Html, Node, Selector};
use std::collections::{HashMap, HashSet, VecDeque};

const MAX_HTML_BYTES: usize = 16 * 1024 * 1024;
const MAX_STORED_DOCS: usize = 16;

struct StoredDoc {
    html: Html,
    nodes: Vec<NodeId>,
    index: HashMap<NodeId, usize>,
}

impl StoredDoc {
    fn new(markup: &str) -> Self {
        Self {
            html: Html::parse_document(markup),
            nodes: Vec::new(),
            index: HashMap::new(),
        }
    }

    fn register(&mut self, id: NodeId) -> usize {
        if let Some(&existing) = self.index.get(&id) {
            return existing;
        }
        let next = self.nodes.len();
        self.nodes.push(id);
        self.index.insert(id, next);
        next
    }
}

/// Per-runtime HTML document store implementing Venera `HtmlDocument` / `HtmlElement` / `HtmlNode`.
#[derive(Default)]
pub struct HtmlStore {
    docs: HashMap<i64, StoredDoc>,
    order: VecDeque<i64>,
}

impl HtmlStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.docs.clear();
        self.order.clear();
    }

    pub fn handle(&mut self, message: &ScriptValue) -> CoreResult<ScriptValue> {
        let func = message
            .get_str("function")
            .ok_or_else(|| CoreError::msg("缺少 HTML 操作类型"))?;

        if func == "parse" {
            let key = message
                .get_i64("key")
                .ok_or_else(|| CoreError::msg("缺少 HTML 文档标识"))?;
            let data = message.get_str("data").unwrap_or("");
            if data.len() > MAX_HTML_BYTES {
                return Err(CoreError::msg("HTML 过大"));
            }
            if !self.docs.contains_key(&key) && self.docs.len() >= MAX_STORED_DOCS {
                while let Some(oldest) = self.order.pop_front() {
                    if self.docs.remove(&oldest).is_some() {
                        break;
                    }
                }
            }
            self.docs.insert(key, StoredDoc::new(data));
            self.order.push_back(key);
            return Ok(ScriptValue::Null);
        }

        if func == "dispose" {
            if let Some(key) = message.get_i64("key") {
                self.docs.remove(&key);
            }
            return Ok(ScriptValue::Null);
        }

        let doc_key = message
            .get_i64("doc")
            .or_else(|| message.get_i64("key"))
            .ok_or_else(|| CoreError::msg("HTML 文档已释放"))?;
        let has_doc_field = message.get("doc").is_some();
        let node_handle = if has_doc_field {
            message.get_i64("key").map(|v| v as usize)
        } else {
            None
        };

        let doc = self
            .docs
            .get_mut(&doc_key)
            .ok_or_else(|| CoreError::msg("HTML 文档已释放"))?;

        let node_id = node_handle.and_then(|idx| doc.nodes.get(idx).copied());

        match func {
            "querySelector" => {
                let query = message.get_str("query").unwrap_or("");
                let selector = parse_selector(query)?;
                let found = doc.html.select(&selector).next().map(|el| el.id());
                Ok(found
                    .map(|id| ScriptValue::Int(doc.register(id) as i64))
                    .unwrap_or(ScriptValue::Null))
            }
            "querySelectorAll" => {
                let query = message.get_str("query").unwrap_or("");
                let selector = parse_selector(query)?;
                let ids: Vec<NodeId> = doc.html.select(&selector).map(|el| el.id()).collect();
                let out = ids
                    .into_iter()
                    .map(|id| ScriptValue::Int(doc.register(id) as i64))
                    .collect();
                Ok(ScriptValue::Array(out))
            }
            "getElementById" => {
                let target_id = message.get_str("id").unwrap_or("");
                let found = doc.html.tree.nodes().find_map(|node| {
                    let el = ElementRef::wrap(node)?;
                    if el.value().id() == Some(target_id) {
                        Some(el.id())
                    } else {
                        None
                    }
                });
                Ok(found
                    .map(|id| ScriptValue::Int(doc.register(id) as i64))
                    .unwrap_or(ScriptValue::Null))
            }
            "dom_querySelector" => {
                let query = message.get_str("query").unwrap_or("");
                let selector = parse_selector(query)?;
                let found = match node_id {
                    Some(nid) => doc
                        .html
                        .tree
                        .get(nid)
                        .and_then(ElementRef::wrap)
                        .and_then(|el| {
                            el.select(&selector)
                                .find(|matched| matched.id() != nid)
                                .map(|matched| matched.id())
                        }),
                    None => doc.html.select(&selector).next().map(|el| el.id()),
                };
                Ok(found
                    .map(|id| ScriptValue::Int(doc.register(id) as i64))
                    .unwrap_or(ScriptValue::Null))
            }
            "dom_querySelectorAll" => {
                let query = message.get_str("query").unwrap_or("");
                let selector = parse_selector(query)?;
                let ids: Vec<NodeId> = match node_id {
                    Some(nid) => doc
                        .html
                        .tree
                        .get(nid)
                        .and_then(ElementRef::wrap)
                        .map(|el| {
                            el.select(&selector)
                                .filter(|matched| matched.id() != nid)
                                .map(|matched| matched.id())
                                .collect()
                        })
                        .unwrap_or_default(),
                    None => doc.html.select(&selector).map(|el| el.id()).collect(),
                };
                let out = ids
                    .into_iter()
                    .map(|id| ScriptValue::Int(doc.register(id) as i64))
                    .collect();
                Ok(ScriptValue::Array(out))
            }
            "getText" | "node_text" => {
                let text = match node_id.and_then(|nid| doc.html.tree.get(nid)) {
                    Some(node) => match node.value() {
                        Node::Text(t) => t.text.to_string(),
                        Node::Comment(c) => c.comment.to_string(),
                        Node::Element(_) => ElementRef::wrap(node)
                            .map(|el| el.text().collect::<String>())
                            .unwrap_or_default(),
                        _ => collect_descendant_text(node),
                    },
                    None => collect_descendant_text(doc.html.tree.root()),
                };
                Ok(ScriptValue::String(text))
            }
            "getAttributes" => {
                let mut entries = Vec::new();
                if let Some(el) = node_id
                    .and_then(|nid| doc.html.tree.get(nid))
                    .and_then(ElementRef::wrap)
                {
                    for (k, v) in el.value().attrs() {
                        entries.push((k.to_string(), ScriptValue::String(v.to_string())));
                    }
                }
                Ok(ScriptValue::Object(entries))
            }
            "getChildren" => {
                let ids: Vec<NodeId> = match node_id.and_then(|nid| doc.html.tree.get(nid)) {
                    Some(node) => node
                        .children()
                        .filter_map(ElementRef::wrap)
                        .map(|el| el.id())
                        .collect(),
                    None => doc
                        .html
                        .tree
                        .root()
                        .children()
                        .filter_map(ElementRef::wrap)
                        .map(|el| el.id())
                        .collect(),
                };
                let out = ids
                    .into_iter()
                    .map(|id| ScriptValue::Int(doc.register(id) as i64))
                    .collect();
                Ok(ScriptValue::Array(out))
            }
            "getNodes" => {
                let ids: Vec<NodeId> = match node_id.and_then(|nid| doc.html.tree.get(nid)) {
                    Some(node) => node.children().map(|child| child.id()).collect(),
                    None => doc
                        .html
                        .tree
                        .root()
                        .children()
                        .map(|child| child.id())
                        .collect(),
                };
                let out = ids
                    .into_iter()
                    .map(|id| ScriptValue::Int(doc.register(id) as i64))
                    .collect();
                Ok(ScriptValue::Array(out))
            }
            "getInnerHTML" => {
                let inner = match node_id
                    .and_then(|nid| doc.html.tree.get(nid))
                    .and_then(ElementRef::wrap)
                {
                    Some(el) => el.inner_html(),
                    None => doc.html.root_element().inner_html(),
                };
                Ok(ScriptValue::String(inner))
            }
            "getParent" => {
                let parent_id = node_id
                    .and_then(|nid| doc.html.tree.get(nid))
                    .and_then(|node| node.parent())
                    .and_then(ElementRef::wrap)
                    .map(|el| el.id());
                Ok(parent_id
                    .map(|id| ScriptValue::Int(doc.register(id) as i64))
                    .unwrap_or(ScriptValue::Null))
            }
            "getClassNames" => {
                let classes: Vec<ScriptValue> = node_id
                    .and_then(|nid| doc.html.tree.get(nid))
                    .and_then(ElementRef::wrap)
                    .map(|el| {
                        el.value()
                            .attr("class")
                            .unwrap_or("")
                            .split_whitespace()
                            .map(|c| ScriptValue::String(c.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                Ok(ScriptValue::Array(classes))
            }
            "getId" => {
                let id_val = node_id
                    .and_then(|nid| doc.html.tree.get(nid))
                    .and_then(ElementRef::wrap)
                    .and_then(|el| el.value().attr("id"))
                    .map(|s| ScriptValue::String(s.to_string()))
                    .unwrap_or(ScriptValue::Null);
                Ok(id_val)
            }
            "getLocalName" => {
                let name = node_id
                    .and_then(|nid| doc.html.tree.get(nid))
                    .and_then(ElementRef::wrap)
                    .map(|el| el.value().name().to_string())
                    .unwrap_or_default();
                Ok(ScriptValue::String(name))
            }
            "getPreviousSibling" => {
                let prev_id = node_id
                    .and_then(|nid| doc.html.tree.get(nid))
                    .and_then(|node| node.prev_siblings().find_map(ElementRef::wrap))
                    .map(|el| el.id());
                Ok(prev_id
                    .map(|id| ScriptValue::Int(doc.register(id) as i64))
                    .unwrap_or(ScriptValue::Null))
            }
            "getNextSibling" => {
                let next_id = node_id
                    .and_then(|nid| doc.html.tree.get(nid))
                    .and_then(|node| node.next_siblings().find_map(ElementRef::wrap))
                    .map(|el| el.id());
                Ok(next_id
                    .map(|id| ScriptValue::Int(doc.register(id) as i64))
                    .unwrap_or(ScriptValue::Null))
            }
            "node_type" => {
                let ty = match node_id
                    .and_then(|nid| doc.html.tree.get(nid))
                    .map(|n| n.value())
                {
                    Some(Node::Text(_)) => "text",
                    Some(Node::Comment(_)) => "comment",
                    Some(Node::Document) => "document",
                    Some(Node::Element(_)) => "element",
                    _ => "element",
                };
                Ok(ScriptValue::String(ty.to_string()))
            }
            "node_toElement" => {
                let is_el = matches!(
                    node_id
                        .and_then(|nid| doc.html.tree.get(nid))
                        .map(|n| n.value()),
                    Some(Node::Element(_))
                );
                if is_el {
                    Ok(node_handle
                        .map(|h| ScriptValue::Int(h as i64))
                        .unwrap_or(ScriptValue::Null))
                } else {
                    Ok(ScriptValue::Null)
                }
            }
            other => Err(CoreError::msg(format!("未知 HTML 操作 {other}"))),
        }
    }
}

fn collect_descendant_text(node: ego_tree::NodeRef<'_, Node>) -> String {
    let mut out = String::new();
    for desc in node.descendants() {
        if let Node::Text(t) = desc.value() {
            out.push_str(&t.text);
        }
    }
    out
}

fn parse_selector(query: &str) -> CoreResult<Selector> {
    let trimmed = query.trim();
    Selector::parse(trimmed)
        .map_err(|e| CoreError::msg(format!("无效 CSS 选择器 ({trimmed}): {e:?}")))
}

/// Element match returned by NovelSource API v1 `host.query(html, selectors, remove)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NovelQueryElement {
    pub text: String,
    pub html: String,
    pub tag: String,
    pub attrs: Vec<(String, String)>,
}

/// Pure-Rust implementation of NovelSource API v1 `host.query(html, selectors, remove)`.
pub fn query_novel_html(
    html_text: &str,
    selectors: &[String],
    remove: &[String],
) -> CoreResult<Vec<(String, Vec<NovelQueryElement>)>> {
    if html_text.len() > MAX_HTML_BYTES {
        return Err(CoreError::msg("HTML 内容过大"));
    }
    if selectors.len() > 40 || selectors.iter().any(|s| s.len() > 512) {
        return Err(CoreError::msg("HTML 查询无效"));
    }

    let mut doc = Html::parse_document(html_text);

    if !remove.is_empty() {
        let mut to_remove: HashSet<NodeId> = HashSet::new();
        for raw_sel in remove {
            let trimmed = raw_sel.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(sel) = Selector::parse(trimmed) {
                for el in doc.select(&sel) {
                    to_remove.insert(el.id());
                }
            }
        }
        for id in to_remove {
            if let Some(mut node) = doc.tree.get_mut(id) {
                node.detach();
            }
        }
    }

    let mut results = Vec::with_capacity(selectors.len());
    for selector_str in selectors {
        let sel = parse_selector(selector_str)?;
        let mut items = Vec::new();
        for el in doc.select(&sel).take(1000) {
            let text = el.text().collect::<String>().trim().to_string();
            let html = el.inner_html();
            let tag = el.value().name().to_string();
            let attrs = el
                .value()
                .attrs()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            items.push(NovelQueryElement {
                text,
                html,
                tag,
                attrs,
            });
        }
        results.push((selector_str.clone(), items));
    }
    Ok(results)
}
