use crate::config::{ConfigError, ConfigStore, DaemonConfig};
use crate::journal::{JournalError, JournalHandle};
use crate::monitor::{MonitorError, MonitorManager};
use crate::registry::{RegistryError, RegistryRollbackError, SlotRegistry};
use crate::slot::{AttachState, SlotError, SlotHandle};
use axum::Json;
use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use futures_util::{SinkExt, StreamExt};
use serial_protocol::{
    Actor, ActorKind, ArchiveListResponse, ClientMessage, CommandResult,
    ConfigureModelFamiliesRequest, ConfigureModelFamiliesResponse, ConfigureModelProfilesRequest,
    ConfigureModelProfilesResponse, ConfigurePortsRequest, ConfigurePortsResponse,
    ConfigureTransportProfilesRequest, ConfigureTransportProfilesResponse, CreateMonitorRequest,
    Cursor, DaemonDiagnosticsResponse, ErrorCode, EventQuery, EventQueryResponse, GapRange,
    HealthResponse, ModelFamilyListResponse, ModelProfileListResponse, MonitorIncidentListResponse,
    MonitorIncidentResponse, MonitorListResponse, MonitorResponse, MonitorStatus, PROTOCOL_VERSION,
    PortDescriptor, ServerMessage, SlotDiagnostics, StatusResponse, StorageDiagnosticsResponse,
    TransportProfileListResponse, UpdateMonitorRequest, encode_control, encode_event,
};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, RwLock, Semaphore, broadcast, mpsc};
use tokio::task::JoinHandle;
use uuid::Uuid;

const OUTBOUND_QUEUE: usize = 512;
mod setup_requests;
// 64 KiB source plus JSON string escaping and request metadata.
const MAX_WS_INCOMING_BYTES: usize = 512 * 1024;
const MAX_WS_CONNECTIONS: usize = 256;

#[derive(Clone)]
pub struct AppState {
    inner: Arc<AppStateInner>,
}

struct AppStateInner {
    config_store: ConfigStore,
    config: RwLock<DaemonConfig>,
    config_updates: Mutex<()>,
    registry: SlotRegistry,
    journal: JournalHandle,
    monitors: MonitorManager,
    macros: crate::macros::MacroCatalog,
    setup_requests: Mutex<HashMap<Uuid, (Instant, serial_protocol::SetupRequest)>>,
    daemon_epoch: Uuid,
    started: Instant,
    ws_connections: Arc<Semaphore>,
}

impl AppState {
    pub fn new(
        config_store: ConfigStore,
        config: DaemonConfig,
        registry: SlotRegistry,
        journal: JournalHandle,
        daemon_epoch: Uuid,
        started: Instant,
    ) -> Self {
        Self::try_new(
            config_store,
            config,
            registry,
            journal,
            daemon_epoch,
            started,
        )
        .expect("AppState requires valid Monitor storage")
    }

    pub fn try_new(
        config_store: ConfigStore,
        config: DaemonConfig,
        registry: SlotRegistry,
        journal: JournalHandle,
        daemon_epoch: Uuid,
        started: Instant,
    ) -> Result<Self, MonitorError> {
        let monitors = MonitorManager::open(
            config_store.paths().monitor_state_file.clone(),
            registry.clone(),
            daemon_epoch,
            config.server_id,
        )?;
        Ok(Self {
            inner: Arc::new(AppStateInner {
                setup_requests: Mutex::new(HashMap::new()),
                macros: crate::macros::MacroCatalog::new(
                    config_store.paths().data_dir.join("macros.json"),
                ),
                config_store,
                config: RwLock::new(config),
                config_updates: Mutex::new(()),
                registry,
                journal,
                monitors,
                daemon_epoch,
                started,
                ws_connections: Arc::new(Semaphore::new(MAX_WS_CONNECTIONS)),
            }),
        })
    }

    pub async fn shutdown(&self) {
        let _update = self.inner.config_updates.lock().await;
        self.inner.monitors.shutdown().await;
        self.inner.registry.shutdown().await;
    }

    async fn configure_ports_transaction(
        &self,
        requested: Vec<serial_protocol::SlotConfig>,
        source: String,
        expected_revision: Option<u64>,
    ) -> Result<(Vec<serial_protocol::SlotSnapshot>, u64), ApiError> {
        let _update = self.inner.config_updates.lock().await;
        let current = self.inner.config.read().await.clone();
        ensure_expected_revision(expected_revision, current.config_revision)?;
        let staged = current
            .staged_with_ports(requested)
            .map_err(ConfigError::from)?;
        let applied = self
            .inner
            .registry
            .apply_replacement_with_source(
                staged.ports.clone(),
                staged.transport_profiles.clone(),
                staged.model_profiles.clone(),
                source,
            )
            .await?;

        match self.inner.config_store.save(&staged) {
            Ok(()) => {
                let snapshots = match applied.commit().await {
                    Ok(snapshots) => snapshots,
                    Err(commit) => {
                        return Err(compensate_commit_failure(
                            &self.inner.config_store,
                            &current,
                            commit,
                        ));
                    }
                };
                let revision = staged.config_revision;
                *self.inner.config.write().await = staged;
                Ok((snapshots, revision))
            }
            Err(save) => match applied.rollback().await {
                Ok(()) => Err(ApiError::Config(save)),
                Err(rollback) => Err(ApiError::ConfigRollback { save, rollback }),
            },
        }
    }

    async fn configure_setup_transaction(
        &self,
        request: serial_protocol::ConfigureSetupRequest,
    ) -> Result<(Vec<serial_protocol::SlotSnapshot>, u64), ApiError> {
        let _update = self.inner.config_updates.lock().await;
        let current = self.inner.config.read().await.clone();
        ensure_expected_revision(Some(request.expected_revision), current.config_revision)?;
        let mut draft = current.clone();
        draft.transport_profiles = request.transport_profiles;
        draft.model_profiles = request.model_profiles;
        draft.model_families = request.model_families;
        let staged = draft
            .staged_with_ports(request.ports)
            .map_err(ConfigError::from)?;
        let applied = self
            .inner
            .registry
            .apply_replacement_with_source(
                staged.ports.clone(),
                staged.transport_profiles.clone(),
                staged.model_profiles.clone(),
                request.source,
            )
            .await?;
        match self.inner.config_store.save(&staged) {
            Ok(()) => {
                let snapshots = applied.commit().await.map_err(|commit| {
                    compensate_commit_failure(&self.inner.config_store, &current, commit)
                })?;
                let revision = staged.config_revision;
                *self.inner.config.write().await = staged;
                Ok((snapshots, revision))
            }
            Err(save) => match applied.rollback().await {
                Ok(()) => Err(ApiError::Config(save)),
                Err(rollback) => Err(ApiError::ConfigRollback { save, rollback }),
            },
        }
    }

    /// Validates and stages every affected actor before persistence. Staging
    /// is inert, so an unavailable actor or save failure can roll back without
    /// publishing a mixed runtime catalog or changing the in-memory config.
    async fn configure_model_profiles_transaction(
        &self,
        requested: Vec<serial_protocol::ModelProfile>,
        expected_revision: Option<u64>,
    ) -> Result<(Vec<serial_protocol::ModelProfile>, u64), ApiError> {
        let _update = self.inner.config_updates.lock().await;
        let current = self.inner.config.read().await.clone();
        ensure_expected_revision(expected_revision, current.config_revision)?;
        let staged = current
            .staged_with_model_profiles(requested)
            .map_err(ConfigError::from)?;
        let applied = self
            .inner
            .registry
            .stage_model_profiles(staged.model_profiles.clone())
            .await?;

        match self.inner.config_store.save(&staged) {
            Ok(()) => {
                if let Err(commit) = applied.commit().await {
                    return Err(compensate_commit_failure(
                        &self.inner.config_store,
                        &current,
                        commit,
                    ));
                }
                let revision = staged.config_revision;
                *self.inner.config.write().await = staged.clone();
                Ok((staged.model_profiles, revision))
            }
            Err(save) => match applied.rollback().await {
                Ok(()) => Err(ApiError::Config(save)),
                Err(rollback) => Err(ApiError::ConfigRollback { save, rollback }),
            },
        }
    }

    async fn configure_model_families_transaction(
        &self,
        requested: Vec<serial_protocol::ModelFamily>,
        expected_revision: Option<u64>,
    ) -> Result<(Vec<serial_protocol::ModelFamily>, u64), ApiError> {
        let _update = self.inner.config_updates.lock().await;
        let current = self.inner.config.read().await.clone();
        ensure_expected_revision(expected_revision, current.config_revision)?;
        let staged = current
            .staged_with_model_families(requested)
            .map_err(ConfigError::from)?;
        self.inner.config_store.save(&staged)?;
        let revision = staged.config_revision;
        let families = staged.model_families.clone();
        *self.inner.config.write().await = staged;
        Ok((families, revision))
    }

    async fn configure_transport_profiles_transaction(
        &self,
        requested: Vec<serial_protocol::TransportProfile>,
        expected_revision: Option<u64>,
    ) -> Result<(Vec<serial_protocol::TransportProfile>, u64), ApiError> {
        let _update = self.inner.config_updates.lock().await;
        let current = self.inner.config.read().await.clone();
        ensure_expected_revision(expected_revision, current.config_revision)?;
        let staged = current
            .staged_with_transport_profiles(requested)
            .map_err(ConfigError::from)?;
        let applied = self
            .inner
            .registry
            .apply_replacement_with_source(
                staged.ports.clone(),
                staged.transport_profiles.clone(),
                staged.model_profiles.clone(),
                "system:transport-profile".to_owned(),
            )
            .await?;

        match self.inner.config_store.save(&staged) {
            Ok(()) => {
                if let Err(commit) = applied.commit().await {
                    return Err(compensate_commit_failure(
                        &self.inner.config_store,
                        &current,
                        commit,
                    ));
                }
                let revision = staged.config_revision;
                *self.inner.config.write().await = staged.clone();
                Ok((staged.transport_profiles, revision))
            }
            Err(save) => match applied.rollback().await {
                Ok(()) => Err(ApiError::Config(save)),
                Err(rollback) => Err(ApiError::ConfigRollback { save, rollback }),
            },
        }
    }
}

fn ensure_expected_revision(expected: Option<u64>, actual: u64) -> Result<(), ApiError> {
    if let Some(expected) = expected
        && expected != actual
    {
        return Err(ApiError::ConfigRevisionMismatch { expected, actual });
    }
    Ok(())
}

fn compensate_commit_failure(
    store: &ConfigStore,
    previous: &DaemonConfig,
    commit: RegistryError,
) -> ApiError {
    match store.save(previous) {
        Ok(()) => ApiError::Registry(commit),
        Err(restore) => ApiError::ConfigCommitRestore {
            commit: Box::new(commit),
            restore,
        },
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/health", get(health))
        .route("/api/v1/status", get(status))
        .route("/api/v1/ports", get(ports))
        .route("/api/v1/history/commands", get(human_command_history))
        .route("/api/v1/macros", get(list_macros).post(save_macro))
        .route("/api/v1/config/ports", put(configure_ports))
        .route("/api/v1/config/setup", put(configure_setup))
        .route("/api/v1/setup/requests", post(setup_requests::create))
        .route(
            "/api/v1/setup/requests/{id}",
            get(setup_requests::read).put(setup_requests::propose),
        )
        .route(
            "/api/v1/config/transport-profiles",
            get(list_transport_profiles).put(configure_transport_profiles),
        )
        .route(
            "/api/v1/config/model-profiles",
            get(list_model_profiles).put(configure_model_profiles),
        )
        .route(
            "/api/v1/config/model-families",
            get(list_model_families).put(configure_model_families),
        )
        .route("/api/v1/archives", get(archives))
        .route("/api/v1/diagnostics", get(diagnostics))
        .route("/api/v1/diagnostics/storage", get(storage_diagnostics))
        .route("/api/v1/ports/{port}/diagnostics", get(port_diagnostics))
        .route("/api/v1/ports/{port}/tail", get(live_tail))
        .route("/api/v1/ports/{port}/recent-activity", get(recent_activity))
        .route("/api/v1/ports/{port}/events", get(events))
        .route(
            "/api/v1/ports/{port}/agent-history",
            get(agent_history).post(clear_agent_history),
        )
        .route("/api/v1/monitors", get(list_monitors).post(create_monitor))
        .route(
            "/api/v1/monitors/{monitor_id}",
            get(get_monitor).put(update_monitor).delete(stop_monitor),
        )
        .route(
            "/api/v1/monitors/{monitor_id}/history",
            axum::routing::delete(delete_monitor_history),
        )
        .route(
            "/api/v1/monitors/{monitor_id}/incidents",
            get(list_monitor_incidents),
        )
        .route(
            "/api/v1/monitors/{monitor_id}/incidents/{incident_id}/ack",
            post(acknowledge_monitor_incident),
        )
        .route("/api/v1/ws", get(websocket))
        .with_state(state)
}

async fn list_macros(
    State(state): State<AppState>,
    Query(query): Query<serial_protocol::MacroListQuery>,
) -> Result<Json<serial_protocol::MacroListResponse>, ApiError> {
    let catalog = state.inner.macros.clone();
    let result = tokio::task::spawn_blocking(move || catalog.list(query))
        .await
        .map_err(|e| ApiError::Internal(e.to_string()))??;
    Ok(Json(result))
}

async fn save_macro(
    State(state): State<AppState>,
    Json(request): Json<serial_protocol::MacroSaveRequest>,
) -> Result<Json<serial_protocol::MacroSaveResponse>, ApiError> {
    let catalog = state.inner.macros.clone();
    let result = tokio::task::spawn_blocking(move || catalog.save(request))
        .await
        .map_err(|e| ApiError::Internal(e.to_string()))??;
    Ok(Json(result))
}

async fn human_command_history(
    State(state): State<AppState>,
    Query(query): Query<serial_protocol::HumanCommandHistoryQuery>,
) -> Result<Json<serial_protocol::HumanCommandHistoryResponse>, ApiError> {
    let server_id = state.inner.config.read().await.server_id;
    Ok(Json(
        state
            .inner
            .journal
            .human_command_history(server_id, query)
            .await?,
    ))
}

async fn agent_history(
    State(state): State<AppState>,
    Path(port): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let store = state.inner.journal.run_history.clone();
    let epoch = state.inner.daemon_epoch;
    // A concurrent write invalidates this tag on the next poll even if the
    // scan below already picked up part of that change.
    let tag = store
        .stable_revision(&port)
        .map(|revision| format!("\"{epoch}-{revision}\""));
    if let Some(tag) = &tag
        && headers
            .get_all(header::IF_NONE_MATCH)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|s| s.split(','))
            .map(str::trim)
            .any(|v| v == "*" || v.strip_prefix("W/").unwrap_or(v) == tag)
    {
        return Ok((StatusCode::NOT_MODIFIED, [(header::ETAG, tag.as_str())]).into_response());
    }
    let server_id = state.inner.config.read().await.server_id;
    let history = tokio::task::spawn_blocking(move || {
        let visibility = store.visibility(&port)?;
        let mut runs = store.list(&port, epoch)?;
        runs.retain(|record| visibility.hidden.binary_search(&record.run.id).is_err());
        let truncated = runs.len() > 200;
        if truncated {
            runs.drain(..runs.len() - 200);
        }
        Ok::<_, std::io::Error>(serial_protocol::AgentHistoryResponse {
            server_id,
            runs,
            visibility,
            truncated,
            indexing: store.indexing.load(std::sync::atomic::Ordering::Acquire),
            warning: store
                .warning
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
        })
    })
    .await
    .map_err(|error| ApiError::Internal(error.to_string()))?
    .map_err(|error| ApiError::Internal(error.to_string()))?;
    let stable = !history.indexing && history.warning.is_none();
    let mut response = Json(history).into_response();
    if stable && let Some(tag) = tag {
        response.headers_mut().insert(
            header::ETAG,
            HeaderValue::from_str(&tag).expect("generated ASCII ETag"),
        );
    }
    Ok(response)
}

async fn clear_agent_history(
    State(state): State<AppState>,
    Path(port): Path<String>,
    Json(request): Json<serial_protocol::AgentHistoryClearRequest>,
) -> Result<Json<serial_protocol::AgentHistoryVisibility>, ApiError> {
    if request
        .run_ids
        .as_ref()
        .is_some_and(|ids| ids.is_empty() || ids.len() > 1000)
    {
        return Err(ApiError::BadRequest(
            "choose 1..=1000 whole Runs, or all ended Runs".into(),
        ));
    }
    let active = state
        .inner
        .registry
        .snapshots()
        .await
        .into_iter()
        .find(|slot| slot.config.port == port)
        .and_then(|slot| slot.active_run)
        .map(|run| run.id);
    let store = state.inner.journal.run_history.clone();
    let epoch = state.inner.daemon_epoch;
    tokio::task::spawn_blocking(move || {
        store.hide(&port, request.run_ids.as_deref(), epoch, active)
    })
    .await
    .map_err(|error| ApiError::Internal(error.to_string()))?
    .map(Json)
    .map_err(|error| match error.kind() {
        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::WouldBlock => {
            ApiError::BadRequest(error.to_string())
        }
        std::io::ErrorKind::NotFound => ApiError::NotFound(error.to_string()),
        _ => ApiError::Internal(error.to_string()),
    })
}

async fn health(State(state): State<AppState>) -> Result<Json<HealthResponse>, ApiError> {
    let config = state.inner.config.read().await;
    Ok(Json(HealthResponse {
        status: "ok".into(),
        server_id: config.server_id,
        daemon_epoch: state.inner.daemon_epoch,
        uptime_ms: state
            .inner
            .started
            .elapsed()
            .as_millis()
            .min(u64::MAX as u128) as u64,
        protocol_version: PROTOCOL_VERSION,
    }))
}

async fn status(State(state): State<AppState>) -> Result<Json<StatusResponse>, ApiError> {
    let config = state.inner.config.read().await;
    Ok(Json(StatusResponse {
        server_id: config.server_id,
        daemon_epoch: state.inner.daemon_epoch,
        protocol_version: PROTOCOL_VERSION,
        config_revision: config.config_revision,
        sequence_write_precondition_supported: true,
        guarded_run_takeover_supported: true,
        serial_context_precondition_supported: true,
        ports: state.inner.registry.snapshots().await,
    }))
}

async fn ports() -> Result<Json<Vec<PortDescriptor>>, ApiError> {
    tokio::task::spawn_blocking(crate::enumerate_ports)
        .await
        .map_err(|_| ApiError::Internal("serial enumeration task failed".into()))?
        .map(Json)
        .map_err(|error| ApiError::Internal(format!("serial enumeration failed: {error}")))
}

async fn configure_ports(
    State(state): State<AppState>,
    Json(request): Json<ConfigurePortsRequest>,
) -> Result<Json<ConfigurePortsResponse>, ApiError> {
    validate_source(&request.source)?;
    // Keep the transaction alive even if the HTTP request is cancelled after
    // physical actors were staged. The spawned task must either commit all
    // three views or run the compensating rollback.
    let transaction = state.clone();
    let (ports, config_revision) = tokio::spawn(async move {
        transaction
            .configure_ports_transaction(request.ports, request.source, request.expected_revision)
            .await
    })
    .await
    .map_err(|_| ApiError::Internal("configuration transaction task failed".into()))??;
    Ok(Json(ConfigurePortsResponse {
        ports,
        config_revision,
    }))
}

fn validate_source(source: &str) -> Result<(), ApiError> {
    if source.is_empty()
        || source.len() > 128
        || source != source.trim()
        || source.chars().any(char::is_control)
    {
        return Err(ApiError::BadRequest(
            "source must contain 1-128 trimmed, non-control UTF-8 bytes".into(),
        ));
    }
    Ok(())
}

async fn configure_setup(
    State(state): State<AppState>,
    Json(request): Json<serial_protocol::ConfigureSetupRequest>,
) -> Result<Json<ConfigurePortsResponse>, ApiError> {
    validate_source(&request.source)?;
    let (ports, config_revision) =
        tokio::spawn(async move { state.configure_setup_transaction(request).await })
            .await
            .map_err(|error| ApiError::Internal(error.to_string()))??;
    Ok(Json(ConfigurePortsResponse {
        ports,
        config_revision,
    }))
}

async fn list_transport_profiles(
    State(state): State<AppState>,
) -> Result<Json<TransportProfileListResponse>, ApiError> {
    let config = state.inner.config.read().await;
    Ok(Json(TransportProfileListResponse {
        profiles: config.transport_profiles.clone(),
        config_revision: config.config_revision,
    }))
}

async fn configure_transport_profiles(
    State(state): State<AppState>,
    Json(request): Json<ConfigureTransportProfilesRequest>,
) -> Result<Json<ConfigureTransportProfilesResponse>, ApiError> {
    let transaction = state.clone();
    let (profiles, config_revision) = tokio::spawn(async move {
        transaction
            .configure_transport_profiles_transaction(request.profiles, request.expected_revision)
            .await
    })
    .await
    .map_err(|_| ApiError::Internal("configuration transaction task failed".into()))??;
    Ok(Json(ConfigureTransportProfilesResponse {
        profiles,
        config_revision,
    }))
}

async fn list_model_profiles(
    State(state): State<AppState>,
) -> Result<Json<ModelProfileListResponse>, ApiError> {
    let config = state.inner.config.read().await;
    Ok(Json(ModelProfileListResponse {
        profiles: config.model_profiles.clone(),
        config_revision: config.config_revision,
    }))
}

async fn configure_model_profiles(
    State(state): State<AppState>,
    Json(request): Json<ConfigureModelProfilesRequest>,
) -> Result<Json<ConfigureModelProfilesResponse>, ApiError> {
    // Mirror the port transaction: the spawned task completes the validate /
    // persist / publish sequence even if the HTTP request is cancelled.
    let transaction = state.clone();
    let (profiles, config_revision) = tokio::spawn(async move {
        transaction
            .configure_model_profiles_transaction(request.profiles, request.expected_revision)
            .await
    })
    .await
    .map_err(|_| ApiError::Internal("configuration transaction task failed".into()))??;
    Ok(Json(ConfigureModelProfilesResponse {
        profiles,
        config_revision,
    }))
}

async fn list_model_families(
    State(state): State<AppState>,
) -> Result<Json<ModelFamilyListResponse>, ApiError> {
    let config = state.inner.config.read().await;
    Ok(Json(ModelFamilyListResponse {
        families: config.model_families.clone(),
        config_revision: config.config_revision,
    }))
}

async fn configure_model_families(
    State(state): State<AppState>,
    Json(request): Json<ConfigureModelFamiliesRequest>,
) -> Result<Json<ConfigureModelFamiliesResponse>, ApiError> {
    let transaction = state.clone();
    let (families, config_revision) = tokio::spawn(async move {
        transaction
            .configure_model_families_transaction(request.families, request.expected_revision)
            .await
    })
    .await
    .map_err(|_| ApiError::Internal("configuration transaction task failed".into()))??;
    Ok(Json(ConfigureModelFamiliesResponse {
        families,
        config_revision,
    }))
}

#[derive(Debug, serde::Deserialize)]
struct ArchiveListQuery {
    port: Option<String>,
}

async fn archives(
    State(state): State<AppState>,
    Query(query): Query<ArchiveListQuery>,
) -> Result<Json<ArchiveListResponse>, ApiError> {
    Ok(Json(state.inner.journal.list_archives(query.port).await?))
}

async fn diagnostics(
    State(state): State<AppState>,
) -> Result<Json<DaemonDiagnosticsResponse>, ApiError> {
    let config = state.inner.config.read().await.clone();
    let handles = state.inner.registry.handles().await;
    let ports = handles
        .into_iter()
        .map(|handle| SlotDiagnostics {
            snapshot: handle.snapshot(),
            subscriber_count: handle.subscriber_count(),
            subscriber_lag_events: handle.subscriber_lag_events(),
        })
        .collect::<Vec<_>>();
    let mut journal = state.inner.journal.diagnostics().await?;
    if ports
        .iter()
        .any(|slot| slot.snapshot.logging == serial_protocol::LoggingState::Degraded)
    {
        journal.logging = serial_protocol::LoggingState::Degraded;
    }
    Ok(Json(DaemonDiagnosticsResponse {
        server_id: config.server_id,
        daemon_epoch: state.inner.daemon_epoch,
        uptime_ms: state
            .inner
            .started
            .elapsed()
            .as_millis()
            .min(u64::MAX as u128) as u64,
        config_revision: config.config_revision,
        websocket_connections: MAX_WS_CONNECTIONS
            .saturating_sub(state.inner.ws_connections.available_permits()),
        websocket_limit: MAX_WS_CONNECTIONS,
        journal,
        ports,
    }))
}

async fn storage_diagnostics(
    State(state): State<AppState>,
) -> Result<Json<StorageDiagnosticsResponse>, ApiError> {
    let mut journal = state.inner.journal.diagnostics().await?;
    if state
        .inner
        .registry
        .snapshots()
        .await
        .iter()
        .any(|slot| slot.logging == serial_protocol::LoggingState::Degraded)
    {
        journal.logging = serial_protocol::LoggingState::Degraded;
    }
    Ok(Json(StorageDiagnosticsResponse { journal }))
}

async fn port_diagnostics(
    State(state): State<AppState>,
    Path(port): Path<String>,
) -> Result<Json<SlotDiagnostics>, ApiError> {
    let handle = state
        .inner
        .registry
        .get(&port)
        .await
        .ok_or_else(|| ApiError::NotFound(format!("unknown port {port}")))?;
    Ok(Json(SlotDiagnostics {
        snapshot: handle.snapshot(),
        subscriber_count: handle.subscriber_count(),
        subscriber_lag_events: handle.subscriber_lag_events(),
    }))
}

async fn events(
    State(state): State<AppState>,
    Path(port): Path<String>,
    Query(mut query): Query<EventQuery>,
) -> Result<Json<EventQueryResponse>, ApiError> {
    // Normal history reads are scoped to this daemon run so an omitted epoch
    // can never surface a matching log from an earlier test cycle. Archived
    // history remains available by explicitly supplying its epoch.
    query.epoch.get_or_insert(state.inner.daemon_epoch);
    Ok(Json(state.inner.journal.query(port, query).await?))
}

#[derive(Debug, serde::Deserialize)]
struct LiveTailQuery {
    tail_events: Option<usize>,
    epoch: Option<Uuid>,
    after_seq: Option<u64>,
}

/// Returns a bounded snapshot from the port's in-memory replay ring. This is
/// the low-latency current-tail path; unlike `/events`, its work is independent
/// of retained journal epochs and the size of the active `.open` segment.
async fn live_tail(
    State(state): State<AppState>,
    Path(port): Path<String>,
    Query(query): Query<LiveTailQuery>,
) -> Result<Json<EventQueryResponse>, ApiError> {
    let cursor = match (query.epoch, query.after_seq) {
        (Some(epoch), Some(after_seq)) => Some(Cursor { epoch, after_seq }),
        (None, None) => None,
        _ => {
            return Err(ApiError::BadRequest(
                "live tail cursor requires both epoch and after_seq".into(),
            ));
        }
    };
    let tail_events = query.tail_events.unwrap_or(200).clamp(1, 2_000);
    let handle = state
        .inner
        .registry
        .get(&port)
        .await
        .ok_or_else(|| ApiError::NotFound(format!("unknown port {port}")))?;
    // Cursor pagination must begin at the oldest still-retained event after
    // the cursor. If EventRing received only `tail_events` here, RingEvicted
    // recovery would select the newest N events and silently skip an older,
    // still-retained portion. The ring is independently bounded to 20k
    // events / 4 MiB; clone that bounded window and page it below.
    let replay_events = if cursor.is_some() {
        usize::MAX
    } else {
        tail_events
    };
    let attach = handle.attach(cursor.as_ref(), replay_events).await?;
    Ok(Json(bounded_live_response(
        attach,
        cursor.as_ref(),
        tail_events,
    )))
}

fn bounded_live_response(
    attach: AttachState,
    cursor: Option<&Cursor>,
    tail_events: usize,
) -> EventQueryResponse {
    let mut events = attach.replay.events;
    let window_limited = cursor.is_some() && events.len() > tail_events;
    if window_limited {
        events.truncate(tail_events);
    }
    let next_after_seq = if window_limited {
        events
            .last()
            .map(|event| event.seq)
            .unwrap_or(attach.snapshot.head_seq)
    } else {
        attach.snapshot.head_seq
    };
    let gaps = attach
        .replay
        .gap
        .as_ref()
        .map(|gap| {
            let first_seq = gap.requested_after_seq.unwrap_or(0).saturating_add(1);
            let last_seq = gap
                .first_available_seq
                .map(|first_available| first_available.saturating_sub(1))
                .unwrap_or(attach.snapshot.head_seq)
                .max(first_seq);
            GapRange {
                epoch: cursor
                    .as_ref()
                    .map_or(attach.snapshot.daemon_epoch, |cursor| cursor.epoch),
                first_seq,
                last_seq,
                reason: gap.reason,
            }
        })
        .into_iter()
        .collect();
    let first_available_seq = attach.snapshot.ring_oldest_seq;
    EventQueryResponse {
        events,
        next_cursor: Some(Cursor {
            epoch: attach.snapshot.daemon_epoch,
            after_seq: next_after_seq,
        }),
        truncated: window_limited || attach.replay.gap.is_some(),
        first_available_seq,
        gaps,
    }
}

#[derive(Debug, serde::Deserialize)]
struct RecentActivityQuery {
    epoch: Uuid,
    after_seq: u64,
    through_seq: u64,
}

/// Returns only serial ownership/interference evidence from the bounded live
/// ring. It is used between two MCP operations and intentionally excludes RX,
/// so a noisy target cannot inflate normal tool results or force a disk scan.
async fn recent_activity(
    State(state): State<AppState>,
    Path(port): Path<String>,
    Query(query): Query<RecentActivityQuery>,
) -> Result<Json<EventQueryResponse>, ApiError> {
    if query.after_seq > query.through_seq {
        return Err(ApiError::BadRequest(
            "after_seq must not exceed through_seq".into(),
        ));
    }
    let handle = state
        .inner
        .registry
        .get(&port)
        .await
        .ok_or_else(|| ApiError::NotFound(format!("unknown port {port}")))?;
    let attach = handle
        .attach(
            Some(&serial_protocol::Cursor {
                epoch: query.epoch,
                after_seq: query.after_seq,
            }),
            2_000,
        )
        .await?;
    let mut relevant = attach
        .replay
        .events
        .into_iter()
        .filter(|event| {
            event.seq <= query.through_seq
                && (event.direction == serial_protocol::Direction::Tx
                    || matches!(
                        event.kind,
                        serial_protocol::EventKind::ControlRevoked
                            | serial_protocol::EventKind::ControlExpired
                            | serial_protocol::EventKind::RunAborted
                            | serial_protocol::EventKind::PortReconfigured
                            | serial_protocol::EventKind::PortRemoved
                    ))
        })
        .collect::<Vec<_>>();
    let truncated = relevant.len() > 32 || attach.replay.gap.is_some();
    if relevant.len() > 32 {
        relevant.drain(..relevant.len() - 32);
    }
    Ok(Json(EventQueryResponse {
        events: relevant,
        next_cursor: Some(serial_protocol::Cursor {
            epoch: attach.snapshot.daemon_epoch,
            after_seq: query.through_seq.min(attach.snapshot.head_seq),
        }),
        truncated,
        first_available_seq: attach.snapshot.ring_oldest_seq,
        gaps: Vec::new(),
    }))
}

#[derive(Debug, serde::Deserialize)]
struct MonitorListQuery {
    port: Option<String>,
    status: Option<MonitorStatus>,
}

async fn create_monitor(
    State(state): State<AppState>,
    Json(request): Json<CreateMonitorRequest>,
) -> Result<Json<MonitorResponse>, ApiError> {
    Ok(Json(state.inner.monitors.create(request).await?))
}

async fn list_monitors(
    State(state): State<AppState>,
    Query(query): Query<MonitorListQuery>,
) -> Result<Json<MonitorListResponse>, ApiError> {
    Ok(Json(
        state
            .inner
            .monitors
            .list(query.port.as_deref(), query.status)
            .await,
    ))
}

async fn get_monitor(
    State(state): State<AppState>,
    Path(monitor_id): Path<Uuid>,
) -> Result<Json<MonitorResponse>, ApiError> {
    Ok(Json(state.inner.monitors.get(monitor_id).await?))
}

async fn update_monitor(
    State(state): State<AppState>,
    Path(monitor_id): Path<Uuid>,
    Json(request): Json<UpdateMonitorRequest>,
) -> Result<Json<MonitorResponse>, ApiError> {
    Ok(Json(
        state.inner.monitors.update(monitor_id, request).await?,
    ))
}

async fn delete_monitor_history(
    State(state): State<AppState>,
    Path(monitor_id): Path<Uuid>,
    Query(query): Query<MonitorMutationQuery>,
) -> Result<Json<MonitorResponse>, ApiError> {
    Ok(Json(
        state
            .inner
            .monitors
            .delete_stopped(monitor_id, query.expected_revision)
            .await?,
    ))
}

async fn stop_monitor(
    State(state): State<AppState>,
    Path(monitor_id): Path<Uuid>,
    Query(query): Query<MonitorMutationQuery>,
) -> Result<Json<MonitorResponse>, ApiError> {
    Ok(Json(
        state
            .inner
            .monitors
            .stop(monitor_id, query.expected_revision)
            .await?,
    ))
}

#[derive(Debug, serde::Deserialize)]
struct MonitorMutationQuery {
    expected_revision: u64,
}

#[derive(Debug, serde::Deserialize)]
struct MonitorIncidentQuery {
    after_incident_seq: Option<u64>,
    limit: Option<usize>,
    #[serde(default)]
    include_acked: bool,
}

async fn list_monitor_incidents(
    State(state): State<AppState>,
    Path(monitor_id): Path<Uuid>,
    Query(query): Query<MonitorIncidentQuery>,
) -> Result<Json<MonitorIncidentListResponse>, ApiError> {
    Ok(Json(
        state
            .inner
            .monitors
            .incidents(
                monitor_id,
                query.after_incident_seq,
                query.limit,
                query.include_acked,
            )
            .await?,
    ))
}

async fn acknowledge_monitor_incident(
    State(state): State<AppState>,
    Path((monitor_id, incident_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<MonitorIncidentResponse>, ApiError> {
    Ok(Json(MonitorIncidentResponse {
        incident: state
            .inner
            .monitors
            .acknowledge_incident(monitor_id, incident_id)
            .await?,
    }))
}

async fn websocket(
    State(state): State<AppState>,
    upgrade: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let connection_permit = state
        .inner
        .ws_connections
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError::TooManyConnections)?;
    Ok(upgrade
        .max_message_size(MAX_WS_INCOMING_BYTES)
        .max_frame_size(MAX_WS_INCOMING_BYTES)
        .on_upgrade(move |socket| async move {
            let _connection_permit = connection_permit;
            serve_socket(socket, state).await;
        })
        .into_response())
}

async fn serve_socket(socket: WebSocket, state: AppState) {
    let (mut sink, mut stream) = socket.split();
    let (outbound, mut outbound_rx) = mpsc::channel::<Message>(OUTBOUND_QUEUE);
    let writer = tokio::spawn(async move {
        while let Some(frame) = outbound_rx.recv().await {
            if sink.send(frame).await.is_err() {
                break;
            }
        }
    });

    let actor = match receive_hello(&mut stream, &outbound, &state).await {
        Ok(actor) => actor,
        Err(()) => {
            drop(outbound);
            let _ = writer.await;
            return;
        }
    };

    let mut subscriptions: HashMap<String, JoinHandle<()>> = HashMap::new();
    while let Some(incoming) = stream.next().await {
        let message = match incoming {
            Ok(Message::Binary(bytes)) => serial_protocol::decode_client_control(&bytes),
            Ok(Message::Text(text)) => serde_json::from_str::<ClientMessage>(&text)
                .map_err(serial_protocol::ProtocolError::from),
            Ok(Message::Ping(payload)) => {
                let _ = outbound.send(Message::Pong(payload)).await;
                continue;
            }
            Ok(Message::Close(_)) | Err(_) => break,
            Ok(Message::Pong(_)) => continue,
        };
        let message = match message {
            Ok(message) => message,
            Err(error) => {
                send_error(
                    &outbound,
                    None,
                    ErrorCode::BadRequest,
                    error.to_string(),
                    false,
                )
                .await;
                continue;
            }
        };
        let request_id = message.request_id();
        if let Err(error) =
            dispatch_message(message, &actor, &state, &outbound, &mut subscriptions).await
        {
            let (code, retryable) = error.protocol_code();
            send_error(
                &outbound,
                Some(request_id),
                code,
                error.to_string(),
                retryable,
            )
            .await;
        }
    }

    for subscription in subscriptions.into_values() {
        subscription.abort();
    }
    state.inner.registry.disconnect_actor(&actor.id).await;
    drop(outbound);
    let _ = writer.await;
}

async fn receive_hello(
    stream: &mut futures_util::stream::SplitStream<WebSocket>,
    outbound: &mpsc::Sender<Message>,
    state: &AppState,
) -> Result<Actor, ()> {
    let message = match tokio::time::timeout(Duration::from_secs(10), stream.next()).await {
        Ok(Some(Ok(Message::Binary(bytes)))) => {
            serial_protocol::decode_client_control(&bytes).map_err(|_| ())?
        }
        Ok(Some(Ok(Message::Text(text)))) => {
            serde_json::from_str::<ClientMessage>(&text).map_err(|_| ())?
        }
        _ => return Err(()),
    };
    let ClientMessage::Hello {
        request_id,
        protocol_version,
        client_name,
        actor_kind,
    } = message
    else {
        send_error(
            outbound,
            Some(message.request_id()),
            ErrorCode::BadRequest,
            "hello must be the first message".into(),
            false,
        )
        .await;
        return Err(());
    };
    if protocol_version != PROTOCOL_VERSION {
        send_error(
            outbound,
            Some(request_id),
            ErrorCode::Conflict,
            format!(
                "protocol version {protocol_version} is unsupported; expected {PROTOCOL_VERSION}"
            ),
            false,
        )
        .await;
        return Err(());
    }
    let actor = match issue_actor(actor_kind, &client_name) {
        Ok(actor) => actor,
        Err(error) => {
            send_error(
                outbound,
                Some(request_id),
                ErrorCode::BadRequest,
                error.to_string(),
                false,
            )
            .await;
            return Err(());
        }
    };
    let server_id = state.inner.config.read().await.server_id;
    send_control(
        outbound,
        ServerMessage::Welcome {
            server_id,
            daemon_epoch: state.inner.daemon_epoch,
            protocol_version: PROTOCOL_VERSION,
            actor: actor.clone(),
        },
    )
    .await?;
    send_control(
        outbound,
        ServerMessage::Result {
            request_id,
            result: CommandResult::HelloAccepted {
                actor: actor.clone(),
            },
        },
    )
    .await?;
    Ok(actor)
}

fn issue_actor(kind: ActorKind, requested_label: &str) -> Result<Actor, &'static str> {
    if kind == ActorKind::System {
        return Err("the system actor kind is reserved for seriald");
    }
    let label = requested_label.trim();
    if label.is_empty() || label.len() > 128 || label.chars().any(char::is_control) {
        return Err("actor label must contain 1-128 non-control UTF-8 bytes");
    }
    let prefix = match kind {
        ActorKind::Human => "human",
        ActorKind::Agent => "agent",
        ActorKind::Script => "script",
        ActorKind::System => unreachable!(),
    };
    Ok(Actor {
        id: format!("{prefix}:{}", Uuid::new_v4().simple()),
        label: label.to_owned(),
        kind,
    })
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_message(
    message: ClientMessage,
    actor: &Actor,
    state: &AppState,
    outbound: &mpsc::Sender<Message>,
    subscriptions: &mut HashMap<String, JoinHandle<()>>,
) -> Result<(), WsError> {
    match message {
        ClientMessage::Hello { .. } => {
            Err(WsError::BadRequest("hello may only be sent once".into()))
        }
        ClientMessage::Attach {
            request_id,
            subscriptions: requested,
        } => {
            let mut attached = Vec::new();
            for request in requested {
                let handle = state
                    .inner
                    .registry
                    .get(&request.port)
                    .await
                    .ok_or_else(|| WsError::NotFound(request.port.clone()))?;
                if let Some(old) = subscriptions.remove(&request.port) {
                    old.abort();
                }
                let attach = handle
                    .attach(request.cursor.as_ref(), request.tail_events)
                    .await?;
                send_attach(outbound, &handle, &attach).await?;
                let port = request.port;
                subscriptions.insert(
                    port.clone(),
                    spawn_live_forwarder(outbound.clone(), handle, attach),
                );
                attached.push(port);
            }
            send_result(
                outbound,
                request_id,
                CommandResult::Attached { ports: attached },
            )
            .await
        }
        ClientMessage::Detach { request_id, ports } => {
            let mut detached = Vec::new();
            for slot in ports {
                if let Some(task) = subscriptions.remove(&slot) {
                    task.abort();
                    detached.push(slot);
                }
            }
            send_result(
                outbound,
                request_id,
                CommandResult::Detached { ports: detached },
            )
            .await
        }
        ClientMessage::Ping { request_id } => {
            send_result(
                outbound,
                request_id,
                CommandResult::Pong {
                    server_wall_time_ns: wall_time_ns(),
                },
            )
            .await
        }
        other => {
            let port = command_slot(&other)
                .ok_or_else(|| WsError::BadRequest("message has no port".into()))?;
            let handle = state
                .inner
                .registry
                .get(port)
                .await
                .ok_or_else(|| WsError::NotFound(port.into()))?;
            let (request_id, result) =
                dispatch_slot_command(other, handle, actor.clone(), &state.inner.macros).await?;
            send_result(outbound, request_id, result).await
        }
    }
}

async fn dispatch_slot_command(
    message: ClientMessage,
    handle: SlotHandle,
    actor: Actor,
    macros: &crate::macros::MacroCatalog,
) -> Result<(Uuid, CommandResult), WsError> {
    let request_id = message.request_id();
    let result = match message {
        ClientMessage::MacroStart {
            control_id,
            fence,
            daemon_epoch,
            generation,
            operation_id,
            expected_run_id,
            sequence_precondition,
            spec,
            ..
        } => {
            let catalog = macros.clone();
            let prepared = tokio::task::spawn_blocking(move || catalog.prepare(spec))
                .await
                .map_err(|e| WsError::BadRequest(e.to_string()))?
                .map_err(|e| WsError::BadRequest(e.to_string()))?;
            handle
                .start_macro(
                    actor,
                    control_id,
                    fence,
                    daemon_epoch,
                    generation,
                    operation_id,
                    expected_run_id,
                    sequence_precondition,
                    prepared,
                )
                .await?
        }
        ClientMessage::MacroStatus { execution_id, .. } => {
            handle.macro_status(actor, execution_id).await?
        }
        ClientMessage::MacroCancel {
            control_id,
            fence,
            execution_id,
            ..
        } => {
            handle
                .cancel_macro(actor, control_id, fence, execution_id)
                .await?
        }
        ClientMessage::AcquireControl { mode, ttl_ms, .. } => {
            handle
                .acquire_control(request_id, actor, mode, ttl_ms, None)
                .await?
        }
        ClientMessage::TakeoverRun {
            expected, ttl_ms, ..
        } => {
            handle
                .acquire_control(
                    request_id,
                    actor,
                    serial_protocol::ControlMode::Takeover,
                    ttl_ms,
                    Some(expected),
                )
                .await?
        }
        ClientMessage::RequestRunStart {
            label,
            metadata,
            ttl_ms,
            ..
        } => {
            handle
                .request_run_start(request_id, actor, label, metadata, ttl_ms)
                .await?
        }
        ClientMessage::DecideRunStart {
            approval_id,
            decision,
            ..
        } => {
            handle
                .decide_run_start(request_id, actor, approval_id, decision)
                .await?
        }
        ClientMessage::CancelRunStart { approval_id, .. } => {
            handle
                .cancel_run_start(request_id, actor, approval_id)
                .await?
        }
        ClientMessage::RenewControl {
            control_id,
            fence,
            ttl_ms,
            ..
        } => {
            handle
                .renew_control(request_id, actor, control_id, fence, ttl_ms)
                .await?
        }
        ClientMessage::ReleaseControl {
            control_id, fence, ..
        } => {
            handle
                .release_control(request_id, actor, control_id, fence)
                .await?
        }
        ClientMessage::CancelAcquire { control_id, .. } => {
            handle.cancel_acquire(request_id, actor, control_id).await?
        }
        ClientMessage::SendHumanCommand {
            expected_generation,
            data,
            operation_id,
            description,
            input,
            ..
        } => {
            handle
                .send_human_input(
                    request_id,
                    actor,
                    expected_generation,
                    data,
                    operation_id,
                    description,
                    input,
                )
                .await?
        }
        ClientMessage::Write {
            control_id,
            fence,
            data,
            operation_id,
            expected_run_id,
            pacing,
            description,
            command_capture_matchers,
            command_sequence,
            sequence_precondition,
            cooperative,
            ..
        } => {
            handle
                .write(
                    request_id,
                    actor,
                    control_id,
                    fence,
                    data,
                    operation_id,
                    expected_run_id,
                    pacing,
                    description,
                    command_capture_matchers,
                    command_sequence,
                    sequence_precondition,
                    cooperative,
                )
                .await?
        }
        ClientMessage::SendBreak {
            control_id,
            fence,
            duration_ms,
            operation_id,
            expected_run_id,
            sequence_precondition,
            ..
        } => {
            handle
                .send_break(
                    request_id,
                    actor,
                    control_id,
                    fence,
                    duration_ms,
                    operation_id,
                    expected_run_id,
                    sequence_precondition,
                )
                .await?
        }
        ClientMessage::TriggerStart {
            control_id,
            fence,
            daemon_epoch,
            generation,
            operation_id,
            expected_run_id,
            sequence_precondition,
            spec,
            ..
        } => {
            handle
                .start_trigger(
                    request_id,
                    actor,
                    control_id,
                    fence,
                    daemon_epoch,
                    generation,
                    operation_id,
                    expected_run_id,
                    sequence_precondition,
                    spec,
                )
                .await?
        }
        ClientMessage::TriggerStatus {
            daemon_epoch,
            generation,
            trigger_id,
            ..
        } => {
            handle
                .trigger_status(request_id, actor, daemon_epoch, generation, trigger_id)
                .await?
        }
        ClientMessage::TriggerCancel {
            control_id,
            fence,
            daemon_epoch,
            generation,
            trigger_id,
            ..
        } => {
            handle
                .cancel_trigger(
                    request_id,
                    actor,
                    control_id,
                    fence,
                    daemon_epoch,
                    generation,
                    trigger_id,
                )
                .await?
        }
        ClientMessage::StartRun {
            control_id,
            fence,
            label,
            metadata,
            ..
        } => {
            handle
                .start_run(request_id, actor, control_id, fence, label, metadata)
                .await?
        }
        ClientMessage::EndRun {
            control_id,
            fence,
            run_id,
            ..
        } => {
            handle
                .end_run(request_id, actor, control_id, fence, run_id)
                .await?
        }
        ClientMessage::Checkpoint {
            control_id,
            fence,
            label,
            ..
        } => {
            handle
                .checkpoint(request_id, actor, control_id, fence, label)
                .await?
        }
        ClientMessage::AcknowledgeRunContext {
            run_id,
            revision,
            through_seq,
            ..
        } => {
            handle
                .acknowledge_run_context(request_id, actor, run_id, revision, through_seq)
                .await?
        }
        ClientMessage::RecordCommandCapture { report, .. } => {
            handle
                .record_command_capture(request_id, actor, *report)
                .await?
        }
        _ => return Err(WsError::BadRequest("unsupported command".into())),
    };
    Ok((request_id, result))
}

async fn send_attach(
    outbound: &mpsc::Sender<Message>,
    handle: &SlotHandle,
    attach: &AttachState,
) -> Result<(), WsError> {
    send_control(
        outbound,
        ServerMessage::Snapshot {
            port: Box::new(attach.snapshot.clone()),
        },
    )
    .await
    .map_err(|_| WsError::Closed)?;
    if let Some(gap) = &attach.replay.gap {
        send_control(
            outbound,
            ServerMessage::Gap {
                port: handle.id().into(),
                requested_after_seq: gap.requested_after_seq,
                first_available_seq: gap.first_available_seq,
                head_seq: attach.snapshot.head_seq,
                reason: gap.reason,
            },
        )
        .await
        .map_err(|_| WsError::Closed)?;
    }
    if let (Some(first), Some(last)) = (attach.replay.events.first(), attach.replay.events.last()) {
        send_control(
            outbound,
            ServerMessage::ReplayBegin {
                port: handle.id().into(),
                from_seq: first.seq,
                through_seq: last.seq,
            },
        )
        .await
        .map_err(|_| WsError::Closed)?;
    }
    for event in &attach.replay.events {
        outbound
            .send(Message::Binary(
                encode_event(event, true)
                    .map_err(|error| WsError::Codec(error.to_string()))?
                    .into(),
            ))
            .await
            .map_err(|_| WsError::Closed)?;
    }
    send_control(
        outbound,
        ServerMessage::Ready {
            port: handle.id().into(),
            head_seq: attach.snapshot.head_seq,
        },
    )
    .await
    .map_err(|_| WsError::Closed)
}

fn spawn_live_forwarder(
    outbound: mpsc::Sender<Message>,
    handle: SlotHandle,
    mut attach: AttachState,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut last_seq = attach.snapshot.head_seq;
        loop {
            match attach.live.recv().await {
                Ok(event) => {
                    if event.daemon_epoch != attach.snapshot.daemon_epoch || event.seq <= last_seq {
                        continue;
                    }
                    last_seq = event.seq;
                    let Ok(frame) = encode_event(&event, false) else {
                        break;
                    };
                    if outbound.send(Message::Binary(frame.into())).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    handle.record_subscriber_lag(skipped);
                    let head = handle.snapshot().head_seq;
                    let message = ServerMessage::Lagged {
                        port: handle.id().into(),
                        from_seq: last_seq.saturating_add(1),
                        to_seq: head.max(last_seq.saturating_add(skipped)),
                    };
                    if send_control(&outbound, message).await.is_err() {
                        break;
                    }
                    // Detach only this port. The caller can recover via the
                    // history endpoint and attach again with a cursor.
                    break;
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    })
}

fn command_slot(message: &ClientMessage) -> Option<&str> {
    match message {
        ClientMessage::AcquireControl { port, .. }
        | ClientMessage::TakeoverRun { port, .. }
        | ClientMessage::RequestRunStart { port, .. }
        | ClientMessage::DecideRunStart { port, .. }
        | ClientMessage::CancelRunStart { port, .. }
        | ClientMessage::RenewControl { port, .. }
        | ClientMessage::ReleaseControl { port, .. }
        | ClientMessage::CancelAcquire { port, .. }
        | ClientMessage::SendHumanCommand { port, .. }
        | ClientMessage::Write { port, .. }
        | ClientMessage::SendBreak { port, .. }
        | ClientMessage::TriggerStart { port, .. }
        | ClientMessage::MacroStart { port, .. }
        | ClientMessage::MacroStatus { port, .. }
        | ClientMessage::MacroCancel { port, .. }
        | ClientMessage::TriggerStatus { port, .. }
        | ClientMessage::TriggerCancel { port, .. }
        | ClientMessage::StartRun { port, .. }
        | ClientMessage::EndRun { port, .. }
        | ClientMessage::Checkpoint { port, .. }
        | ClientMessage::AcknowledgeRunContext { port, .. }
        | ClientMessage::RecordCommandCapture { port, .. } => Some(port),
        _ => None,
    }
}

async fn send_result(
    outbound: &mpsc::Sender<Message>,
    request_id: Uuid,
    result: CommandResult,
) -> Result<(), WsError> {
    send_control(outbound, ServerMessage::Result { request_id, result })
        .await
        .map_err(|_| WsError::Closed)
}

async fn send_control(outbound: &mpsc::Sender<Message>, message: ServerMessage) -> Result<(), ()> {
    let frame = encode_control(&message).map_err(|_| ())?;
    outbound
        .send(Message::Binary(frame.into()))
        .await
        .map_err(|_| ())
}

async fn send_error(
    outbound: &mpsc::Sender<Message>,
    request_id: Option<Uuid>,
    code: ErrorCode,
    message: String,
    retryable: bool,
) {
    let _ = send_control(
        outbound,
        ServerMessage::Error {
            request_id,
            code,
            message,
            retryable,
        },
    )
    .await;
}

#[derive(Debug, thiserror::Error)]
enum WsError {
    #[error("request is invalid: {0}")]
    BadRequest(String),
    #[error("unknown port {0}")]
    NotFound(String),
    #[error("connection output is closed")]
    Closed,
    #[error("wire codec failed: {0}")]
    Codec(String),
    #[error(transparent)]
    Slot(#[from] SlotError),
}

impl WsError {
    fn protocol_code(&self) -> (ErrorCode, bool) {
        match self {
            Self::BadRequest(_) | Self::Codec(_) => (ErrorCode::BadRequest, false),
            Self::NotFound(_) => (ErrorCode::NotFound, false),
            Self::Closed => (ErrorCode::Internal, true),
            Self::Slot(error) => match error {
                SlotError::MacroActive => (ErrorCode::Conflict, false),
                SlotError::MacroNotFound(_) => (ErrorCode::NotFound, false),
                SlotError::MacroInvalid(_) | SlotError::InvalidHumanLineInput => {
                    (ErrorCode::BadRequest, false)
                }
                SlotError::PortOffline | SlotError::Closed | SlotError::ReplyDropped => {
                    (ErrorCode::PortOffline, true)
                }
                SlotError::Control(crate::control::ControlError::NotOwner) => {
                    (ErrorCode::ControlRequired, false)
                }
                SlotError::Control(crate::control::ControlError::Busy) => {
                    (ErrorCode::Conflict, true)
                }
                SlotError::Control(_) => (ErrorCode::StaleFence, false),
                SlotError::CursorAhead => (ErrorCode::CursorAhead, false),
                SlotError::RunAlreadyActive
                | SlotError::NoActiveRun
                | SlotError::RunMismatch
                | SlotError::WriteRunMissing { .. }
                | SlotError::WriteRunMismatch { .. }
                | SlotError::WriteRunNotOwner { .. }
                | SlotError::TriggerActive
                | SlotError::TriggerNotOwner { .. }
                | SlotError::TriggerEpochMismatch
                | SlotError::TriggerGenerationMismatch
                | SlotError::GenerationMismatch
                | SlotError::RunStartApprovalPending
                | SlotError::RunContextNotCovered
                | SlotError::RequestIdReused => (ErrorCode::Conflict, false),
                SlotError::PartialWrite { .. }
                | SlotError::WriteOutcomeUncertain { .. }
                | SlotError::BreakFailed { .. } => (ErrorCode::WriteOutcomeUncertain, false),
                SlotError::UserReadRequired { .. } => (ErrorCode::UserReadRequired, false),
                SlotError::RunStartApprovalNotFound { .. } => (ErrorCode::NotFound, false),
                SlotError::RunStartApprovalNotApprover => (ErrorCode::ControlRequired, false),
                SlotError::SequenceBoundaryChanged { .. } => {
                    (ErrorCode::SequenceBoundaryChanged, false)
                }
                SlotError::ProfileChangeBusy => (ErrorCode::ProfileChangeBusy, false),
                SlotError::WriteLeaseTooShort { .. } => (ErrorCode::Conflict, true),
                SlotError::WriteResultExpired => (ErrorCode::IdempotencyExpired, false),
                SlotError::WriteIdempotencyCapacity => (ErrorCode::ResourceExhausted, false),
                SlotError::TriggerNotFound { .. } => (ErrorCode::NotFound, false),
                SlotError::BreakUnsupported => (ErrorCode::BreakUnsupported, false),
                SlotError::WriteTooLarge
                | SlotError::EmptyWrite
                | SlotError::InvalidCommandDescription
                | SlotError::InvalidCommandSequenceAudit
                | SlotError::WriteDeadlineExceeded { .. }
                | SlotError::InvalidBreakDuration
                | SlotError::InvalidTriggerAction
                | SlotError::TriggerInitialWriteTooLarge
                | SlotError::InvalidTriggerInterval
                | SlotError::InvalidTriggerTimeout
                | SlotError::InvalidTriggerMaxFires
                | SlotError::InvalidTriggerPatterns
                | SlotError::TriggerTotalBytesTooLarge
                | SlotError::InvalidLabel
                | SlotError::RunMetadataTooManyKeys { .. }
                | SlotError::RunMetadataTooLarge { .. }
                | SlotError::RunStartActorKind
                | SlotError::InvalidCommandCapture { .. } => (ErrorCode::BadRequest, false),
                SlotError::SlotIdChanged => (ErrorCode::Internal, false),
            },
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error(transparent)]
    Macro(#[from] crate::macros::MacroError),
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error(transparent)]
    Registry(#[from] RegistryError),
    #[error("configuration persistence failed ({save}); runtime rollback also failed ({rollback})")]
    ConfigRollback {
        save: ConfigError,
        rollback: RegistryRollbackError,
    },
    #[error(
        "runtime commit failed ({commit}); restoring the previous persisted configuration also failed ({restore})"
    )]
    ConfigCommitRestore {
        commit: Box<RegistryError>,
        restore: ConfigError,
    },
    #[error(transparent)]
    Journal(#[from] JournalError),
    #[error(transparent)]
    Monitor(#[from] MonitorError),
    #[error(transparent)]
    Slot(#[from] SlotError),
    #[error("{0}")]
    NotFound(String),
    #[error("request is invalid: {0}")]
    BadRequest(String),
    #[error("the seriald WebSocket connection limit has been reached")]
    TooManyConnections,
    #[error("configuration revision mismatch: expected {expected}, current {actual}")]
    ConfigRevisionMismatch { expected: u64, actual: u64 },
    #[error("{0}")]
    Internal(String),
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        if matches!(
            &self,
            Self::Slot(
                SlotError::PartialWrite { .. }
                    | SlotError::WriteOutcomeUncertain { .. }
                    | SlotError::BreakFailed { .. }
            )
        ) {
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "code": ErrorCode::WriteOutcomeUncertain,
                    "message": self.to_string(),
                    "retryable": false,
                })),
            )
                .into_response();
        }
        if let Self::Journal(JournalError::QueryBudgetExceeded {
            phase,
            scanned_bytes,
            elapsed_ms,
        }) = &self
        {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(serde_json::json!({
                    "code": ErrorCode::QueryBudgetExceeded,
                    "message": self.to_string(),
                    "retryable": true,
                    "phase": phase,
                    "scanned_bytes": scanned_bytes,
                    "elapsed_ms": elapsed_ms,
                    "retry_hint": "Retry from the last returned epoch/cursor with a smaller window or narrower filter; do not restart from sequence zero."
                })),
            )
                .into_response();
        }
        let (status, code) = match &self {
            Self::Macro(crate::macros::MacroError::Conflict { .. }) => {
                (StatusCode::CONFLICT, ErrorCode::Conflict)
            }
            Self::Macro(crate::macros::MacroError::NotFound(_)) => {
                (StatusCode::NOT_FOUND, ErrorCode::NotFound)
            }
            Self::Macro(
                crate::macros::MacroError::Invalid(_) | crate::macros::MacroError::Script(_),
            ) => (StatusCode::BAD_REQUEST, ErrorCode::BadRequest),
            Self::Config(ConfigError::Validation(_)) => {
                (StatusCode::BAD_REQUEST, ErrorCode::BadRequest)
            }
            Self::Registry(
                RegistryError::InvalidConfig(_) | RegistryError::IdentityLimit { .. },
            ) => (StatusCode::BAD_REQUEST, ErrorCode::BadRequest),
            Self::Registry(RegistryError::Slot(SlotError::ProfileChangeBusy)) => {
                (StatusCode::CONFLICT, ErrorCode::ProfileChangeBusy)
            }
            Self::Registry(RegistryError::Shutdown | RegistryError::Degraded) => {
                (StatusCode::SERVICE_UNAVAILABLE, ErrorCode::Unavailable)
            }
            Self::Journal(JournalError::InvalidConfig(_) | JournalError::InvalidPortId) => {
                (StatusCode::BAD_REQUEST, ErrorCode::BadRequest)
            }
            Self::Journal(JournalError::InvalidRegex(_)) => {
                (StatusCode::BAD_REQUEST, ErrorCode::RegexInvalid)
            }
            Self::Journal(JournalError::QueryBudgetExceeded { .. }) => (
                StatusCode::TOO_MANY_REQUESTS,
                ErrorCode::QueryBudgetExceeded,
            ),
            Self::Monitor(MonitorError::NotFound(_) | MonitorError::UnknownSlot(_)) => {
                (StatusCode::NOT_FOUND, ErrorCode::NotFound)
            }
            Self::Monitor(
                MonitorError::RequestIdReused(_) | MonitorError::RevisionMismatch { .. },
            ) => (StatusCode::CONFLICT, ErrorCode::Conflict),
            Self::Monitor(MonitorError::Capacity | MonitorError::ActiveCapacity) => {
                (StatusCode::TOO_MANY_REQUESTS, ErrorCode::ResourceExhausted)
            }
            Self::Monitor(MonitorError::InvalidSpec(_) | MonitorError::CursorAhead) => {
                (StatusCode::BAD_REQUEST, ErrorCode::BadRequest)
            }
            Self::NotFound(_) => (StatusCode::NOT_FOUND, ErrorCode::NotFound),
            Self::BadRequest(_) => (StatusCode::BAD_REQUEST, ErrorCode::BadRequest),
            Self::TooManyConnections => {
                (StatusCode::TOO_MANY_REQUESTS, ErrorCode::ResourceExhausted)
            }
            Self::ConfigRevisionMismatch { .. } => {
                (StatusCode::CONFLICT, ErrorCode::ConfigRevisionMismatch)
            }
            Self::Slot(
                SlotError::PartialWrite { .. }
                | SlotError::WriteOutcomeUncertain { .. }
                | SlotError::BreakFailed { .. },
            ) => (StatusCode::CONFLICT, ErrorCode::WriteOutcomeUncertain),
            Self::Config(_)
            | Self::Macro(_)
            | Self::Registry(_)
            | Self::ConfigRollback { .. }
            | Self::ConfigCommitRestore { .. }
            | Self::Journal(_)
            | Self::Monitor(_)
            | Self::Slot(_)
            | Self::Internal(_) => (StatusCode::INTERNAL_SERVER_ERROR, ErrorCode::Internal),
        };
        (
            status,
            Json(serde_json::json!({ "code": code, "message": self.to_string() })),
        )
            .into_response()
    }
}

fn wall_time_ns() -> i64 {
    chrono::Utc::now().timestamp_nanos_opt().unwrap_or_else(|| {
        chrono::Utc::now()
            .timestamp_millis()
            .saturating_mul(1_000_000)
    })
}

#[cfg(test)]
mod tests {
    use axum::{
        Router,
        body::{Body, to_bytes},
        extract::Path,
        http::{Request, StatusCode},
        routing::get,
    };
    use tower::ServiceExt;

    #[tokio::test]
    async fn setup_commits_catalogs_and_bindings_together_and_rejects_stale_or_invalid_drafts() {
        use crate::{
            config::{ConfigPaths, ConfigStore},
            control::ControlLimits,
            journal::{JournalConfig, JournalManager},
            registry::SlotRegistry,
        };
        use serial_protocol::{ConfigureSetupRequest, ModelFamily, ModelProfile, SlotConfig};
        let directory = tempfile::tempdir().unwrap();
        let store = ConfigStore::new(ConfigPaths::from_root(directory.path()));
        let config = store.load_or_create().unwrap().config;
        let revision = config.config_revision;
        let journal =
            JournalManager::open(JournalConfig::new(store.paths().journal_dir.clone())).unwrap();
        let epoch = uuid::Uuid::new_v4();
        let started = std::time::Instant::now();
        let registry = SlotRegistry::new(
            epoch,
            started,
            journal.handle(),
            vec![],
            vec![],
            vec![],
            ControlLimits::default(),
        );
        let state = super::AppState::new(store, config, registry, journal.handle(), epoch, started);
        let draft = ConfigureSetupRequest {
            ports: vec![SlotConfig {
                port: "COM-WIZARD-TEST".into(),
                transport_profile: None,
                model_profile: Some("new-behavior".into()),
                model_family: Some("family".into()),
                model_name: Some("board".into()),
                enabled: false,
            }],
            transport_profiles: vec![],
            model_profiles: vec![ModelProfile {
                name: "new-behavior".into(),
                shell_prompt: Some("dut# ".into()),
                uboot_prompt: Some("=> ".into()),
                write_eol: Some("\r".into()),
                echo: None,
                write_chunk_size: Some(1),
                write_chunk_delay_ms: Some(1),
            }],
            model_families: vec![ModelFamily {
                name: "family".into(),
                model_names: vec!["board".into()],
            }],
            expected_revision: revision,
            source: "human:test".into(),
        };
        let mut invalid = draft.clone();
        invalid.ports[0].model_profile = Some("missing".into());
        assert!(state.configure_setup_transaction(invalid).await.is_err());
        assert_eq!(
            state.inner.config_store.load().unwrap().config_revision,
            revision
        );
        assert!(state.inner.registry.snapshots().await.is_empty());
        let (ports, committed) = state
            .configure_setup_transaction(draft.clone())
            .await
            .unwrap();
        assert_eq!(committed, revision + 1);
        assert_eq!(ports[0].config, draft.ports[0]);
        let persisted = state.inner.config_store.load().unwrap();
        assert_eq!(persisted.ports, draft.ports);
        assert_eq!(persisted.model_profiles, draft.model_profiles);
        assert_eq!(persisted.model_families, draft.model_families);
        assert!(state.configure_setup_transaction(draft).await.is_err());
        assert_eq!(
            state.inner.config_store.load().unwrap().config_revision,
            committed
        );
        state.shutdown().await;
        journal.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn macro_http_catalog_validates_revisions_sharing_and_has_no_serial_side_effects() {
        use crate::config::{ConfigPaths, ConfigStore};
        use crate::control::ControlLimits;
        use crate::journal::{JournalConfig, JournalManager};
        use crate::registry::SlotRegistry;
        use serial_protocol::{MacroListResponse, MacroSaveResponse};
        let directory = tempfile::tempdir().unwrap();
        let store = ConfigStore::new(ConfigPaths::from_root(directory.path()));
        let config = store.load_or_create().unwrap().config;
        let journal =
            JournalManager::open(JournalConfig::new(store.paths().journal_dir.clone())).unwrap();
        let epoch = uuid::Uuid::new_v4();
        let started = std::time::Instant::now();
        let registry = SlotRegistry::new(
            epoch,
            started,
            journal.handle(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            ControlLimits::default(),
        );
        let state = super::AppState::new(store, config, registry, journal.handle(), epoch, started);
        let app = super::router(state.clone());
        let source = serde_json::json!({
            "id":"reusable", "name":"Reusable macro", "description":"Test serial macro",
            "script":"cmd(\"help\");", "parameters":{}
        });
        let post = |value: serde_json::Value| {
            Request::builder()
                .method("POST")
                .uri("/api/v1/macros")
                .header("content-type", "application/json")
                .body(Body::from(value.to_string()))
                .unwrap()
        };
        let response = app.clone().oneshot(post(source.clone())).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let saved: MacroSaveResponse =
            serde_json::from_slice(&to_bytes(response.into_body(), 100_000).await.unwrap())
                .unwrap();
        assert_eq!(saved.definition.revision, 1);
        assert!(!saved.definition.shared);
        let list = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/macros")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let list: MacroListResponse =
            serde_json::from_slice(&to_bytes(list.into_body(), 100_000).await.unwrap()).unwrap();
        assert!(list.macros.is_empty());
        assert_eq!(
            app.clone()
                .oneshot(post(source.clone()))
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
        let mut shared = source.clone();
        shared["expected_revision"] = 1.into();
        shared["shared"] = true.into();
        let response = app.clone().oneshot(post(shared)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let list = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/macros")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let list: MacroListResponse =
            serde_json::from_slice(&to_bytes(list.into_body(), 100_000).await.unwrap()).unwrap();
        assert_eq!(list.macros.len(), 1);
        assert_eq!(list.macros[0].revision, 2);
        let mut invalid = source;
        invalid["id"] = "invalid".into();
        invalid["script"] = "cmd(\"help\"); shell(\"host\");".into();
        assert_eq!(
            app.clone().oneshot(post(invalid)).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
        let history = app
            .oneshot(
                Request::builder()
                    .uri("/api/v1/history/commands")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(history.status(), StatusCode::OK);
        assert!(state.inner.registry.snapshots().await.is_empty());
        state.shutdown().await;
        journal.shutdown().await.unwrap();
    }

    #[test]
    fn ambiguous_physical_writes_have_a_distinct_non_retryable_wire_error() {
        let partial = super::WsError::Slot(crate::slot::SlotError::PartialWrite {
            written: 2,
            total: 4,
            generation: 7,
            event_seq: Some(42),
            operation_id: Some(uuid::Uuid::new_v4()),
            message: "driver acknowledgement was lost".into(),
        });
        assert_eq!(
            partial.protocol_code(),
            (serial_protocol::ErrorCode::WriteOutcomeUncertain, false)
        );

        let dropped = super::WsError::Slot(crate::slot::SlotError::WriteOutcomeUncertain {
            operation_id: Some(uuid::Uuid::new_v4()),
            message: "Slot reply was lost after dispatch".into(),
        });
        assert_eq!(
            dropped.protocol_code(),
            (serial_protocol::ErrorCode::WriteOutcomeUncertain, false)
        );

        let failed_break = super::WsError::Slot(crate::slot::SlotError::BreakFailed {
            message: "failed to clear BREAK: operation not supported; BREAK may still be asserted"
                .into(),
        });
        assert_eq!(
            failed_break.protocol_code(),
            (serial_protocol::ErrorCode::WriteOutcomeUncertain, false)
        );
    }

    #[tokio::test]
    async fn ambiguous_physical_write_http_errors_are_also_explicitly_non_retryable() {
        let response = axum::response::IntoResponse::into_response(super::ApiError::Slot(
            crate::slot::SlotError::BreakFailed {
                message:
                    "failed to clear BREAK: operation not supported; BREAK may still be asserted"
                        .into(),
            },
        ));
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body = to_bytes(response.into_body(), 4096).await.unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["code"], "write_outcome_uncertain");
        assert_eq!(value["retryable"], false);
    }

    #[tokio::test]
    async fn encoded_macos_device_path_round_trips_through_port_route() {
        async fn echo_port(Path(port): Path<String>) -> String {
            port
        }

        let app = Router::new().route("/api/v1/ports/{port}/events", get(echo_port));
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/v1/ports/%2Fdev%2Fcu.usbserial-210/events")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            to_bytes(response.into_body(), 1024).await.unwrap(),
            "/dev/cu.usbserial-210"
        );
    }
}
