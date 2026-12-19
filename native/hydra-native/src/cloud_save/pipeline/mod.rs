mod types;

use std::collections::{btree_map::Entry, BTreeMap, HashSet};
use std::path::Path;

use napi::bindgen_prelude::Error;
use napi_derive::napi;

use super::identity::{
    build_snapshot_variant, local_id, normalize_text, portable_bindings, store_user_identity,
    LocalResolutionBindings, SnapshotVariant, UserLocationCoverage, DISCOVERY_ENGINE_VERSION,
};
use super::local_snapshot::types::DiscoveredLocalSaveFile;
use super::local_snapshot::{
    build_local_game_snapshot, BuildLocalGameSnapshotInput, LocalGameSnapshotWithHash,
};
use super::manifest::types::CloudSaveGameId;
use super::manifest::{get_save_rules_for_game, GetSaveRulesForGameInput};
use super::path_resolution::{
    build_context, resolve_save_rules, rule_is_store_excluded, ResolveSaveRulesInput,
};
use super::save_scanner::{scan_resolved_save_rules, ScannedCloudSaveRule};

pub use types::BuildLocalGameSnapshotPipelineInput;

const DYNAMIC_PATH_PRIORITY: u8 = 0;
const STATIC_PATH_PRIORITY: u8 = 1;
const STATIC_FILE_PRIORITY: u8 = 2;

fn coverage_authority(identity_authority: &str) -> String {
    match identity_authority {
        "active" => "authoritative",
        "known" | "literal" => "exact",
        _ => "inferred",
    }
    .to_string()
}

fn collect_discovered_files(
    shop: &str,
    object_id: &str,
    save_namespace_key: &str,
    environment_id: &str,
    scanned_rules: Vec<ScannedCloudSaveRule>,
) -> Result<
    (
        Vec<SnapshotVariant>,
        Vec<DiscoveredLocalSaveFile>,
        Vec<UserLocationCoverage>,
    ),
    String,
> {
    let mut discovered_by_path = BTreeMap::new();
    let mut coverage = Vec::new();
    let mut identity_by_candidate = BTreeMap::<String, (String, String)>::new();
    let mut variants_by_id = BTreeMap::<String, SnapshotVariant>::new();

    for rule in scanned_rules {
        let path_priority = if rule
            .resolved_paths
            .iter()
            .any(|path| !path.dynamic && Path::new(&path.path).is_file())
        {
            STATIC_FILE_PRIORITY
        } else if rule.resolved_paths.iter().any(|path| !path.dynamic) {
            STATIC_PATH_PRIORITY
        } else {
            DYNAMIC_PATH_PRIORITY
        };
        // A custom rule that overlaps a manifest rule must not rename an
        // already tracked file and create a second remote identity.
        let priority = (rule.source != "custom", path_priority);
        for scanned_path in rule.scanned_paths {
            let store_user = store_user_identity(shop, scanned_path.store_user_id.as_deref());
            let authority = store_user.authority.clone();
            let coverage_authority = coverage_authority(&authority);
            let concrete_user_segment = store_user.concrete_folder_id.clone();
            let bindings = portable_bindings(shop, object_id, store_user);
            let variant =
                build_snapshot_variant(save_namespace_key, &bindings, scanned_path.case_sensitive);
            let variant_id = variant.variant_id.clone();
            if let Some(existing) = variants_by_id.insert(variant_id.clone(), variant.clone()) {
                if existing.kind != variant.kind
                    || existing.steam_id64 != variant.steam_id64
                    || existing.concrete_folder_id != variant.concrete_folder_id
                {
                    return Err("cloud_save_variant_metadata_mismatch".to_string());
                }
            }
            identity_by_candidate.insert(
                scanned_path.candidate_id.clone(),
                (variant_id.clone(), coverage_authority.clone()),
            );
            for file in scanned_path.files {
                let relative_path = normalize_text(&file.relative_path.replace('\\', "/"));
                let provenance = vec![format!("{}:{}", rule.source, rule.rule_id)];
                let discovered = DiscoveredLocalSaveFile {
                    variant_id: variant_id.clone(),
                    rule_id: rule.rule_id.clone(),
                    raw_path: rule.raw_path.clone(),
                    absolute_path: file.absolute_path.clone(),
                    relative_path,
                    local_bindings: LocalResolutionBindings {
                        environment_id: environment_id.to_string(),
                        root_id: local_id(&[environment_id, &scanned_path.resolved_path]),
                        prefix_generation_id: None,
                        concrete_user_segment: concrete_user_segment.clone(),
                        concrete_path: scanned_path.resolved_path.clone(),
                    },
                    confidence: coverage_authority.clone(),
                    provenance,
                };

                match discovered_by_path.entry(file.absolute_path) {
                    Entry::Vacant(entry) => {
                        entry.insert((priority, discovered));
                    }
                    Entry::Occupied(mut entry) => {
                        let (existing_priority, existing) = entry.get_mut();
                        let replace = priority > *existing_priority
                            || (priority == *existing_priority
                                && (
                                    &discovered.variant_id,
                                    &discovered.raw_path,
                                    &discovered.relative_path,
                                ) < (
                                    &existing.variant_id,
                                    &existing.raw_path,
                                    &existing.relative_path,
                                ));
                        if replace {
                            let mut replacement = discovered;
                            replacement
                                .provenance
                                .extend(existing.provenance.iter().cloned());
                            replacement.provenance.sort();
                            replacement.provenance.dedup();
                            entry.insert((priority, replacement));
                        } else {
                            existing.provenance.extend(discovered.provenance);
                            existing.provenance.sort();
                            existing.provenance.dedup();
                        }
                    }
                }
            }
        }

        for mut item in rule.coverage {
            if let Some((variant_id, authority)) = identity_by_candidate.get(&item.candidate_id) {
                item.variant_id = Some(variant_id.clone());
                item.authority = authority.clone();
            }
            coverage.push(item);
        }
    }

    let mut discovered_by_identity = BTreeMap::new();
    let mut ambiguous = HashSet::new();
    for (_, discovered) in discovered_by_path.into_values() {
        let identity = (
            discovered.variant_id.clone(),
            discovered.raw_path.clone(),
            discovered.relative_path.clone(),
        );
        match discovered_by_identity.entry(identity.clone()) {
            Entry::Vacant(entry) => {
                entry.insert(discovered);
            }
            Entry::Occupied(entry) if entry.get().absolute_path != discovered.absolute_path => {
                ambiguous.insert(identity);
                coverage.push(UserLocationCoverage {
                    candidate_id: local_id(&[
                        "ambiguous",
                        &discovered.variant_id,
                        &discovered.raw_path,
                        &discovered.relative_path,
                    ]),
                    rule_id: discovered.rule_id.clone(),
                    variant_id: Some(discovered.variant_id.clone()),
                    raw_path: Some(discovered.raw_path.clone()),
                    relative_path: Some(discovered.relative_path.clone()),
                    selected_root: true,
                    authority: discovered.confidence.clone(),
                    outcome: "partial".to_string(),
                    enumerated_completely: false,
                    warning_codes: vec!["ambiguous-location".to_string()],
                });
            }
            Entry::Occupied(_) => {}
        }
    }
    for identity in ambiguous {
        discovered_by_identity.remove(&identity);
    }
    coverage.sort_by(|left, right| {
        left.rule_id
            .cmp(&right.rule_id)
            .then_with(|| left.variant_id.cmp(&right.variant_id))
            .then_with(|| left.candidate_id.cmp(&right.candidate_id))
    });

    Ok((
        variants_by_id.into_values().collect(),
        discovered_by_identity.into_values().collect(),
        coverage,
    ))
}

#[napi]
pub async fn build_local_game_snapshot_pipeline(
    input: BuildLocalGameSnapshotPipelineInput,
) -> napi::Result<LocalGameSnapshotWithHash> {
    let shop = input.shop;
    let object_id = input.object_id;
    let save_namespace_key = format!("{shop}:{object_id}");
    let save_rules = get_save_rules_for_game(GetSaveRulesForGameInput {
        shop: shop.clone(),
        object_id: object_id.clone(),
        title: input.title,
        remote_id: input.remote_id,
        user_data_path: input.user_data_path,
        source_url: input.source_url,
    })
    .await?;
    let manifest_key = save_rules.manifest_key;
    let rule_source_revision = save_rules.rule_source_revision;
    let mut rules = save_rules.rules;
    rules.extend(input.extra_rules.unwrap_or_default());
    let resolution_input = ResolveSaveRulesInput {
        shop: shop.clone(),
        object_id: object_id.clone(),
        platform: input.platform.clone(),
        home_dir: input.home_dir.clone(),
        documents_dir: input.documents_dir.clone(),
        app_data_dir: input.app_data_dir.clone(),
        executable_path: input.executable_path.clone(),
        wine_prefix_path: input.wine_prefix_path.clone(),
        steam_path: input.steam_path.clone(),
        rules,
        ignore_store_conditions: None,
    };
    let scanned = scan_rules_with_store_fallback(resolution_input).await?;
    let store_fallback_rules = scanned.store_fallback_rules;
    let environment_id = input.environment_id;
    let namespace_for_collect = save_namespace_key.clone();
    let shop_for_collect = shop.clone();
    let object_for_collect = object_id.clone();
    let (variants, discovered_files, coverage) = tokio::task::spawn_blocking(move || {
        collect_discovered_files(
            &shop_for_collect,
            &object_for_collect,
            &namespace_for_collect,
            &environment_id,
            scanned.scanned_rules,
        )
    })
    .await
    .map_err(|error| Error::from_reason(error.to_string()))?
    .map_err(Error::from_reason)?;

    let mut snapshot = build_local_game_snapshot(BuildLocalGameSnapshotInput {
        game_id: CloudSaveGameId { shop, object_id },
        manifest_key,
        rule_source_revision,
        discovery_engine_version: DISCOVERY_ENGINE_VERSION,
        coverage,
        variants,
        files: discovered_files,
        hash_cache: input.hash_cache,
    })
    .await?;
    snapshot.store_fallback_rules = store_fallback_rules;
    Ok(snapshot)
}

pub(crate) struct StoreFallbackScan {
    pub scanned_rules: Vec<ScannedCloudSaveRule>,
    pub store_fallback_rules: Vec<String>,
}

/// Hydra labels every catalogue entry as a "steam" game even when the
/// installed copy is a GOG, Epic or Ubisoft build, whose save rules in the
/// manifest are restricted to that store. Rules for this store are scanned
/// first; only when they produce no file at all are the other stores'
/// rules consulted. A copy whose saves live in a store-specific path is
/// then backed up, while a regular copy never sees a foreign path.
pub(crate) async fn scan_rules_with_store_fallback(
    input: ResolveSaveRulesInput,
) -> napi::Result<StoreFallbackScan> {
    let scanned_rules = {
        let primary_input = ResolveSaveRulesInput {
            ignore_store_conditions: None,
            ..input.clone()
        };
        let resolved_rules = resolve_save_rules(primary_input)?;
        scan_resolved_save_rules(resolved_rules).await?
    };
    if scanned_rules_have_files(&scanned_rules) {
        return Ok(StoreFallbackScan {
            scanned_rules,
            store_fallback_rules: Vec::new(),
        });
    }

    let context = build_context(&ResolveSaveRulesInput {
        ignore_store_conditions: None,
        ..input.clone()
    })
    .map_err(Error::from_reason)?;
    let store_excluded = input
        .rules
        .iter()
        .filter(|rule| rule_is_store_excluded(&rule.when, &context))
        .map(|rule| rule.rule_id.clone())
        .collect::<HashSet<_>>();
    if store_excluded.is_empty() {
        return Ok(StoreFallbackScan {
            scanned_rules,
            store_fallback_rules: Vec::new(),
        });
    }

    let fallback_rules = resolve_save_rules(ResolveSaveRulesInput {
        ignore_store_conditions: Some(true),
        ..input
    })?;
    let fallback_scanned = scan_resolved_save_rules(fallback_rules).await?;
    if !scanned_rules_have_files(&fallback_scanned) {
        return Ok(StoreFallbackScan {
            scanned_rules,
            store_fallback_rules: Vec::new(),
        });
    }

    let store_fallback_rules = fallback_scanned
        .iter()
        .filter(|rule| {
            store_excluded.contains(&rule.rule_id)
                && rule
                    .scanned_paths
                    .iter()
                    .any(|path| !path.files.is_empty())
        })
        .map(|rule| rule.raw_path.clone())
        .collect();

    Ok(StoreFallbackScan {
        scanned_rules: fallback_scanned,
        store_fallback_rules,
    })
}

fn scanned_rules_have_files(scanned_rules: &[ScannedCloudSaveRule]) -> bool {
    scanned_rules
        .iter()
        .any(|rule| rule.scanned_paths.iter().any(|path| !path.files.is_empty()))
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use tempfile::tempdir;

    use super::*;
    use crate::cloud_save::manifest::types::{CloudSaveRule, CloudSaveRuleCondition};
    use crate::cloud_save::path_resolution::{ResolvedCloudSavePath, ResolveSaveRulesInput};
    use crate::cloud_save::save_scanner::{ScannedCloudSaveFile, ScannedCloudSavePath};

    fn scanned_rule(
        raw_path: &str,
        user: Option<&str>,
        absolute_path: &str,
        relative_path: &str,
    ) -> ScannedCloudSaveRule {
        ScannedCloudSaveRule {
            rule_id: format!("rule-{raw_path}"),
            kind: "dir".into(),
            raw_path: raw_path.into(),
            source: "test".into(),
            tags: vec!["save".into()],
            when: vec![],
            resolved_paths: vec![ResolvedCloudSavePath {
                path: absolute_path.into(),
                case_sensitive: false,
                dynamic: user.is_some(),
                scan_root: None,
            }],
            unresolved_tokens: vec![],
            scanned_paths: vec![ScannedCloudSavePath {
                candidate_id: format!("candidate-{user:?}"),
                resolved_path: Path::new(absolute_path)
                    .parent()
                    .unwrap()
                    .display()
                    .to_string(),
                store_user_id: user.map(ToString::to_string),
                case_sensitive: false,
                files: vec![ScannedCloudSaveFile {
                    absolute_path: absolute_path.into(),
                    relative_path: relative_path.into(),
                }],
            }],
            coverage: vec![],
        }
    }

    fn store_rule(rule_id: &str, raw_path: &str, store: Option<&str>) -> CloudSaveRule {
        CloudSaveRule {
            rule_id: rule_id.into(),
            kind: "dir".into(),
            raw_path: raw_path.into(),
            source: "ludusavi".into(),
            tags: vec!["save".into()],
            when: store
                .map(|store| CloudSaveRuleCondition {
                    os: Some("windows".into()),
                    store: Some(store.into()),
                })
                .into_iter()
                .collect(),
            preferred_path: None,
        }
    }

    fn store_fallback_input(prefix: &Path, rules: Vec<CloudSaveRule>) -> ResolveSaveRulesInput {
        ResolveSaveRulesInput {
            shop: "steam".into(),
            object_id: "203160".into(),
            platform: "linux".into(),
            home_dir: "/home/hydra".into(),
            documents_dir: Some("/home/hydra/Documents".into()),
            app_data_dir: Some("/home/hydra/.config".into()),
            executable_path: Some("/games/Tomb Raider/TombRaider.exe".into()),
            wine_prefix_path: Some(prefix.display().to_string()),
            steam_path: None,
            rules,
            ignore_store_conditions: None,
        }
    }

    fn wine_profile(prefix: &Path, file: &str) -> PathBuf {
        let save = prefix.join("drive_c/users/steamuser").join(file);
        fs::create_dir_all(save.parent().unwrap()).unwrap();
        fs::write(&save, b"save").unwrap();
        save
    }

    #[tokio::test]
    async fn other_stores_are_only_a_fallback_when_this_store_has_no_save() {
        let temp = tempdir().unwrap();
        let steam_save = wine_profile(temp.path(), "Documents/OnlineFix/203160/profile.dat");
        let gog_rule = store_rule(
            "gog",
            "<winDocuments>/My Games/Tomb Raider",
            Some("gog"),
        );
        let steam_rule = store_rule(
            "onlinefix",
            "<winDocuments>/OnlineFix/203160",
            Some("steam"),
        );
        let input = store_fallback_input(temp.path(), vec![steam_rule, gog_rule.clone()]);

        // Only the GOG path exists: the steam rule finds nothing, the GOG rule is used.
        fs::remove_file(&steam_save).unwrap();
        let gog_save = wine_profile(temp.path(), "Documents/My Games/Tomb Raider/profile.dat");
        let scanned = scan_rules_with_store_fallback(input.clone()).await.unwrap();
        assert_eq!(scanned.store_fallback_rules, vec!["<winDocuments>/My Games/Tomb Raider"]);
        let files = scanned
            .scanned_rules
            .iter()
            .flat_map(|rule| rule.scanned_paths.iter().flat_map(|path| path.files.iter()))
            .collect::<Vec<_>>();
        assert_eq!(files.len(), 1);
        assert!(files[0].absolute_path.ends_with("My Games/Tomb Raider/profile.dat"));

        // Both exist: this store's rule wins and the fallback stays off.
        fs::write(&steam_save, b"save").unwrap();
        let scanned = scan_rules_with_store_fallback(input).await.unwrap();
        assert!(scanned.store_fallback_rules.is_empty());
        let raw_paths = scanned
            .scanned_rules
            .iter()
            .filter(|rule| rule.scanned_paths.iter().any(|path| !path.files.is_empty()))
            .map(|rule| rule.raw_path.as_str())
            .collect::<Vec<_>>();
        assert_eq!(raw_paths, vec!["<winDocuments>/OnlineFix/203160"]);
        assert!(gog_save.exists());
    }

    #[tokio::test]
    async fn a_game_without_any_save_reports_no_fallback() {
        let temp = tempdir().unwrap();
        let input = store_fallback_input(
            temp.path(),
            vec![store_rule("gog", "<winDocuments>/My Games/Tomb Raider", Some("gog"))],
        );

        let scanned = scan_rules_with_store_fallback(input).await.unwrap();

        assert!(scanned.store_fallback_rules.is_empty());
        assert!(scanned
            .scanned_rules
            .iter()
            .all(|rule| rule.scanned_paths.iter().all(|path| path.files.is_empty())));
    }

    #[test]
    fn keeps_same_relative_file_for_two_store_users() {
        let temp = tempdir().unwrap();
        let first = temp.path().join("111111/S0000.sl2");
        let second = temp.path().join("222222/S0000.sl2");
        fs::create_dir_all(first.parent().unwrap()).unwrap();
        fs::create_dir_all(second.parent().unwrap()).unwrap();
        fs::write(&first, b"same").unwrap();
        fs::write(&second, b"same").unwrap();

        let (variants, files, _) = collect_discovered_files(
            "steam",
            "814380",
            "steam:814380",
            "environment",
            vec![
                scanned_rule(
                    "<winAppData>/Sekiro/<storeUserId>",
                    Some("111111"),
                    &first.display().to_string(),
                    "S0000.sl2",
                ),
                scanned_rule(
                    "<winAppData>/Sekiro/<storeUserId>",
                    Some("222222"),
                    &second.display().to_string(),
                    "S0000.sl2",
                ),
            ],
        )
        .unwrap();

        assert_eq!(files.len(), 2);
        assert_eq!(variants.len(), 2);
        assert_ne!(files[0].variant_id, files[1].variant_id);
    }

    #[test]
    fn assigns_variant_coverage_to_an_empty_store_user_root() {
        let temp = tempdir().unwrap();
        let profile = temp.path().join("76561197960267366");
        fs::create_dir_all(&profile).unwrap();
        let candidate_id = "candidate-empty-profile".to_string();
        let raw_path = "<winAppData>/Sekiro/<storeUserId>/S0000.sl2";
        let rule = ScannedCloudSaveRule {
            rule_id: "sekiro-save".into(),
            kind: "file".into(),
            raw_path: raw_path.into(),
            source: "ludusavi".into(),
            tags: vec!["save".into()],
            when: vec![],
            resolved_paths: vec![],
            unresolved_tokens: vec![],
            scanned_paths: vec![ScannedCloudSavePath {
                candidate_id: candidate_id.clone(),
                resolved_path: profile.display().to_string(),
                store_user_id: Some("76561197960267366".into()),
                case_sensitive: false,
                files: vec![],
            }],
            coverage: vec![UserLocationCoverage {
                candidate_id,
                rule_id: "sekiro-save".into(),
                variant_id: None,
                raw_path: Some(raw_path.into()),
                relative_path: None,
                selected_root: true,
                authority: "inferred".into(),
                outcome: "scanned".into(),
                enumerated_completely: true,
                warning_codes: vec![],
            }],
        };

        let (variants, files, coverage) =
            collect_discovered_files("steam", "814380", "steam:814380", "environment", vec![rule])
                .unwrap();

        assert!(files.is_empty());
        assert_eq!(variants.len(), 1);
        assert_eq!(variants[0].kind, "opaque-folder");
        assert_eq!(
            variants[0].concrete_folder_id.as_deref(),
            Some("76561197960267366")
        );
        assert_eq!(coverage.len(), 1);
        assert_eq!(
            coverage[0].variant_id.as_deref(),
            Some(variants[0].variant_id.as_str())
        );
        assert_eq!(coverage[0].authority, "exact");
        assert!(coverage[0].selected_root);
        assert!(coverage[0].enumerated_completely);
    }

    #[test]
    fn keeps_leaf_parent_coverage_generic_without_creating_a_default_variant() {
        let candidate_id = "candidate-profiles-parent".to_string();
        let raw_path = "<home>/Game/PlayerProfile<storeUserId>.sav";
        let rule = ScannedCloudSaveRule {
            rule_id: "profile-save".into(),
            kind: "file".into(),
            raw_path: raw_path.into(),
            source: "ludusavi".into(),
            tags: vec!["save".into()],
            when: vec![],
            resolved_paths: vec![],
            unresolved_tokens: vec![],
            scanned_paths: vec![],
            coverage: vec![UserLocationCoverage {
                candidate_id,
                rule_id: "profile-save".into(),
                variant_id: None,
                raw_path: Some(raw_path.into()),
                relative_path: None,
                selected_root: true,
                authority: "inferred".into(),
                outcome: "scanned".into(),
                enumerated_completely: true,
                warning_codes: vec![],
            }],
        };

        let (variants, files, coverage) =
            collect_discovered_files("steam", "1", "steam:1", "environment", vec![rule]).unwrap();

        assert!(variants.is_empty());
        assert!(files.is_empty());
        assert_eq!(coverage.len(), 1);
        assert!(coverage[0].variant_id.is_none());
        assert!(coverage[0].selected_root);
        assert!(coverage[0].enumerated_completely);
    }

    #[test]
    fn manifest_identity_wins_when_a_custom_rule_finds_the_same_file() {
        let temp = tempdir().unwrap();
        let save = temp.path().join("slot.sav");
        fs::write(&save, b"same").unwrap();
        let mut custom = scanned_rule(
            "<custom><windows><winDocuments>/Game",
            None,
            &save.display().to_string(),
            "slot.sav",
        );
        custom.source = "custom".into();
        let mut manifest = scanned_rule(
            "<winDocuments>/Game",
            None,
            &save.display().to_string(),
            "slot.sav",
        );
        manifest.source = "ludusavi".into();

        let (_, files, _) = collect_discovered_files(
            "steam",
            "1",
            "steam:1",
            "environment",
            vec![custom, manifest],
        )
        .unwrap();

        assert_eq!(files.len(), 1);
        assert_eq!(files[0].raw_path, "<winDocuments>/Game");
    }
}
