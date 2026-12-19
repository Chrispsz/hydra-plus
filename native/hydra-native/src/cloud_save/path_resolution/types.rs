use napi_derive::napi;

use crate::cloud_save::manifest::types::{CloudSaveRule, CloudSaveRuleCondition};

#[napi(object)]
#[derive(Clone)]
pub struct ResolveSaveRulesInput {
    pub shop: String,
    pub object_id: String,
    pub platform: String,
    pub home_dir: String,
    pub documents_dir: Option<String>,
    pub app_data_dir: Option<String>,
    pub executable_path: Option<String>,
    pub wine_prefix_path: Option<String>,
    pub steam_path: Option<String>,
    pub rules: Vec<CloudSaveRule>,
    /// Hydra labels every catalogue entry as a "steam" game even when the
    /// installed copy is a GOG/Epic/Uplay build. Rules restricted to
    /// another store are only consulted as a fallback (snapshot) or to
    /// honour a raw path that was already uploaded (restore), so the flag
    /// travels with the resolution request instead of being global.
    pub ignore_store_conditions: Option<bool>,
}

pub struct PathResolutionContext {
    pub shop: String,
    pub object_id: String,
    pub platform: String,
    pub home_dir: String,
    pub os_username: String,
    pub documents_dir: Option<String>,
    pub app_data_dir: Option<String>,
    pub local_app_data_dir: Option<String>,
    pub public_dir: Option<String>,
    pub program_data_dir: Option<String>,
    pub windows_dir: Option<String>,
    pub saved_games_dir: Option<String>,
    pub xdg_data_dir: Option<String>,
    pub xdg_config_dir: Option<String>,
    pub install_dir: Option<String>,
    pub wine_prefix_path: Option<String>,
    pub windows_compatibility: bool,
    pub derived_steam_root: Option<String>,
    pub configured_steam_root: Option<String>,
    pub store_user_id: Option<String>,
    pub ignore_store_conditions: bool,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ResolvedCloudSavePath {
    pub path: String,
    pub case_sensitive: bool,
    pub dynamic: bool,
    pub scan_root: Option<String>,
}

#[napi(object)]
pub struct ResolvedCloudSaveRule {
    pub rule_id: String,
    pub kind: String,
    pub raw_path: String,
    pub source: String,
    pub tags: Vec<String>,
    pub when: Vec<CloudSaveRuleCondition>,
    pub resolved_paths: Vec<ResolvedCloudSavePath>,
    pub unresolved_tokens: Vec<String>,
}
