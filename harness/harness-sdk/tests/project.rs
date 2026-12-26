use openworker_sdk::{load_project, ProjectBindings};
#[test]
fn cross_language_project() -> anyhow::Result<()> {
    let bindings: ProjectBindings = serde_json::from_value(
        serde_json::json!({"models":{"support-model":{"provider":"Local","name":"qwen3-coder-next"}},"tools":["billing.list_charges","billing.get_refund_policy","billing.open_case"]}),
    )?;
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/project");
    let p = load_project(&dir, &bindings)?;
    assert_eq!(
        p.agent("support-assistant", "case-first")?.id(),
        "support-assistan-e7df871cbdb86d8620edcf6af1d3f2fd"
    );
    assert_eq!(
        p.agent("support-assistant", "original")?.id(),
        "support-assistan-12cdab032a7b00079e960b92041cd7bb"
    );
    assert!(load_project(&dir, &ProjectBindings::default()).is_err());
    assert!(p.agent("support-assistant", "unknown").is_err());
    let guarded = load_project(dir.with_file_name("project-snapshot"), &bindings)?;
    assert_eq!(
        guarded.definitions[&("support-assistant".into(), "case-first".into())].digest,
        "8b4234c2ab9734544ef5cdd31aa10daadaeb62cc409cc402339856db15ec9cd3"
    );
    assert!(guarded.agent("support-assistant", "case-first").is_err());
    assert!(guarded.agent("support-assistant", "original").is_ok());
    Ok(())
}
