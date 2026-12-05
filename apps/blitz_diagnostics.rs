use blitz_control_protocol::document::snapshot_document;
use blitz_control_protocol::in_process::DocumentControl;
use blitz_control_protocol::{
    ControlScriptBackend, DebugError, DebugResponse, DiagnosticsRequest, SnapshotRequest,
};

pub(crate) fn run(
    document: &mut (impl ControlScriptBackend + blitz_script::DebugDocument),
    control: &mut DocumentControl,
    request: DiagnosticsRequest,
) -> DebugResponse {
    let result = match request {
        DiagnosticsRequest::Snapshot(request) => {
            snapshot_document(document, request, control.next_revision())
                .map(DebugResponse::Snapshot)
        }
        DiagnosticsRequest::Metrics | DiagnosticsRequest::WaitForIdle => snapshot_document(
            document,
            SnapshotRequest {
                include_dom: false,
                include_layout: false,
                include_computed_style: false,
                node_ids: Vec::new(),
            },
            control.next_revision(),
        )
        .map(|snapshot| {
            if matches!(request, DiagnosticsRequest::Metrics) {
                DebugResponse::Metrics(snapshot.metrics)
            } else {
                DebugResponse::Idle(snapshot.revisions)
            }
        }),
        DiagnosticsRequest::Capture(request) => control
            .capture(document, request)
            .map(DebugResponse::Captured),
        DiagnosticsRequest::Evaluate { script } => {
            blitz_script::DebugDocument::eval_json(document, &script)
                .map(DebugResponse::Evaluated)
                .map_err(|message| DebugError {
                    code: "scriptError".into(),
                    message,
                })
        }
        _ => Err(DebugError {
            code: "unsupportedRequest".into(),
            message: "this diagnostics request is not supported by the native page".into(),
        }),
    };
    result.unwrap_or_else(DebugResponse::Error)
}

// Both application documents own the same native script backend. Keep the
// driver's input and script operations on the document's owning thread.
macro_rules! impl_debug_document {
    ($document:ty) => {
        impl blitz_script::DebugDocument for $document {
            fn current_url(&self) -> Option<String> {
                Some(blitz_dom::Document::inner(self).url().to_string())
            }

            fn eval_json(&mut self, source: &str) -> Result<serde_json::Value, String> {
                self.document
                    .with_embedder_host(|host| host.eval_json(source))
            }

            fn wait_with<T>(
                &mut self,
                mut wait: impl FnMut(&mut Self, &mut std::task::Context<'_>) -> std::task::Poll<T>,
            ) -> T {
                let window_waker = self.window_waker.clone();
                let result = nagoya::block_on(std::future::poll_fn(|cx| {
                    blitz_dom::Document::poll(
                        self,
                        Some(std::task::Context::from_waker(cx.waker())),
                    );
                    wait(self, cx)
                }));
                if let Some(waker) = &window_waker {
                    blitz_dom::Document::poll(self, Some(std::task::Context::from_waker(waker)));
                }
                result
            }

            fn console_entries_after(&self, sequence: u64) -> Vec<blitz_script::DiagnosticEntry> {
                self.document
                    .console_entries()
                    .into_iter()
                    .filter(|entry| entry.sequence > sequence)
                    .collect()
            }

            fn runtime_errors_after(&self, sequence: u64) -> Vec<blitz_script::DiagnosticEntry> {
                self.document
                    .runtime_errors()
                    .into_iter()
                    .filter(|entry| entry.sequence > sequence)
                    .collect()
            }

            fn handle_ui_event_to_node(
                &mut self,
                event: blitz_traits::events::UiEvent,
                node: blitz_dom::NodeId,
            ) {
                self.document.handle_ui_event_to_node(event, node);
            }
        }
    };
}

pub(crate) use impl_debug_document;
