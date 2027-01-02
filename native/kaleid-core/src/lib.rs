pub mod convert;
pub mod error;
pub mod html;
pub mod image_ops;
pub mod runtime;
pub mod value;
pub mod wire;

pub use error::{CoreError, CoreResult};
pub use html::{query_novel_html, HtmlStore, NovelQueryElement};
pub use image_ops::{validate_image, ImageInfo, ImageStore};
pub use runtime::{
    run_isolated_compute, run_modify_image, CompletedEval, OutboundAction, RuntimeConfig,
    RuntimeMode, RuntimeState, ScriptSession,
};
pub use value::ScriptValue;
