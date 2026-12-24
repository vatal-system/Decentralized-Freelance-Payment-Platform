/**
 * tokenAllowlistConfig.test.ts
 *
 * Issue #467: the escrow only accepts allowlisted tokens, so a deployment must
 * list the configured XLM and USDC contracts and say how to onboard an asset.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { KNOWN_EVENTS } from "../lib/events";

const repoRoot = path.resolve(__dirname, "../../..");
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), "utf8");

describe("escrow token allowlist deployment", () => {
  it("lists the configured USDC and XLM contracts right after init", () => {
    const script = read("scripts/deploy_testnet.sh");

    const init = script.indexOf('invoke_tx "init escrow"');
    const usdc = script.indexOf('set_allowed_token --token "$USDC_CONTRACT_ID" --allowed true');
    const xlm = script.indexOf('set_allowed_token --token "$XLM_CONTRACT_ID" --allowed true');
    expect(init).toBeGreaterThan(-1);
    expect(usdc).toBeGreaterThan(init);
    expect(xlm).toBeGreaterThan(init);
  });

  it("records both allowlist transactions in the deployment evidence", () => {
    const script = read("scripts/deploy_testnet.sh");
    const example = JSON.stringify(JSON.parse(read("deployments/testnet.example.json")));

    for (const name of ["escrow_allow_usdc", "escrow_allow_xlm"]) {
      expect(script).toContain(`"${name}"`);
      expect(example).toContain(name);
    }
  });

  it("documents asset onboarding and the supported token semantics", () => {
    const assets = read("docs/ASSETS.md");

    expect(assets).toContain("## Escrow token allowlist");
    expect(assets).toContain("set_allowed_token");
    expect(assets).toContain("SEP-41");
    expect(assets).toContain("fee-on-transfer");
  });

  it("decodes the allowlist event", () => {
    expect(KNOWN_EVENTS.has("token_allowlist_updated")).toBe(true);
  });
});
