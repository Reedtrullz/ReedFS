#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { exit, stderr, stdout } from "node:process";

import { validateWorkflowActions } from "./workflow-actions.mjs";

const root = resolve(import.meta.dirname, "..");
const failures = [];

function read(path) {
  return readFileSync(resolve(root, path), "utf8");
}

function check(condition, message) {
  if (!condition) failures.push(message);
}

function countMatches(source, pattern) {
  return source.match(pattern) ?? [];
}

function dockerignoreHasLine(pattern) {
  return dockerignore.split(/\r?\n/).some((line) => line.trim() === pattern);
}

const ci = read(".github/workflows/ci.yml");
const codeql = read(".github/workflows/codeql.yml");
const dependabot = read(".github/dependabot.yml");
const dockerfile = read("Dockerfile");
const dockerignore = read(".dockerignore");
const bootstrapRfmsShared = read("scripts/bootstrap-rfms-shared.mjs");
const nginx = read("nginx.conf");
const packageJson = JSON.parse(read("package.json"));
const ansibleCfg = read("ansible.cfg");
const inventory = read("inventory/hosts.yml");
const playbook = read("ansible-playbook.yml");
const branchProtectionRunbook = read("docs/runbooks/branch-protection.md");
const releaseCloseoutRunbook = read("docs/runbooks/release-closeout.md");
const branchProtectionChecker = read("scripts/check-branch-protection.mjs");
const exactShaReleaseChecker = read("scripts/check-exact-sha-release.mjs");

check(!/Cross-Origin-Opener-Policy|Cross-Origin-Embedder-Policy/.test(nginx), "nginx.conf must not set COOP/COEP headers");

for (const [name, command] of Object.entries(packageJson.scripts ?? {})) {
  if (name.startsWith("test:visual")) {
    check(!command.includes("--pass-with-no-tests"), `${name} must not use --pass-with-no-tests`);
  }
}
check(packageJson.scripts?.bootstrap === "node scripts/bootstrap-rfms-shared.mjs", "package.json must expose pnpm run bootstrap for RFMS shared setup");
check(packageJson.scripts?.["bootstrap:check"] === "node scripts/bootstrap-rfms-shared.mjs --check", "package.json must expose pnpm run bootstrap:check for RFMS shared verification");

const requiredActions = [
  "actions/checkout",
  "actions/setup-node",
  "docker/login-action",
  "docker/build-push-action",
  "appleboy/ssh-action",
  "gitleaks/gitleaks-action",
  "github/codeql-action/init",
  "github/codeql-action/analyze",
  "aquasecurity/trivy-action",
];
const workflows = Object.fromEntries(
  readdirSync(resolve(root, ".github/workflows"))
    .filter((file) => /\.ya?ml$/.test(file))
    .map((file) => [file, read(`.github/workflows/${file}`)]),
);
failures.push(...validateWorkflowActions(workflows, requiredActions));

check(/^permissions:\n\s+contents: read/m.test(ci), "workflow must define least-privilege top-level permissions");

for (const ecosystem of ["npm", "github-actions", "docker"]) {
  check(dependabot.includes(`package-ecosystem: ${ecosystem}`), `Dependabot must monitor ${ecosystem}`);
}
check((dependabot.match(/directory:\s*\//g) ?? []).length >= 3, "Dependabot npm/actions/docker updates must target the repository root");
check((dependabot.match(/interval:\s*weekly/g) ?? []).length >= 3, "Dependabot npm/actions/docker updates must run weekly");
check(
  /package-ecosystem:\s*docker[\s\S]*ignore:\s*-\s*dependency-name:\s*node[\s\S]*version-update:semver-major/.test(dependabot),
  "Dependabot Docker updates must ignore Node semver-major bumps; Node major upgrades require a dedicated LTS/toolchain migration plan"
);

check(codeql.includes("security-events: write"), "CodeQL workflow must have security-events write permission");
check(codeql.includes("languages: javascript-typescript"), "CodeQL workflow must analyze JavaScript/TypeScript");
check(codeql.includes("build-mode: none"), "CodeQL workflow must use no-build analysis for JS/TS");

check(ci.includes("image-ref: rfs:pr-smoke-${{ github.sha }}"), "Trivy scan must inspect the PR-safe smoke image");
check(ci.includes("severity: HIGH,CRITICAL") && ci.includes("exit-code: '1'"), "Trivy scan must fail on HIGH/CRITICAL vulnerabilities");

const concurrencyMatch = ci.match(/concurrency:\n\s+group:\s+\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\n\s+cancel-in-progress:\s*(.+)$/m);
const cancelInProgress = concurrencyMatch?.[1]?.trim();
check(
  cancelInProgress === "false" || cancelInProgress === String.fromCharCode(36) + "{{ github.event_name == 'pull_request' }}",
  "workflow must serialize runs per workflow/ref so VPS deploys cannot overlap (PR-only cancel allowed)",
);
check(ci.includes("security-events: write"), "gitleaks job must have security-events write permission");
check(ci.includes("pull-requests: read"), "gitleaks job must have pull-requests read permission for pull_request runs");
check(ci.includes("node scripts/bootstrap-rfms-shared.mjs") && bootstrapRfmsShared.includes("810fc9652da431eaf8978b85bf4af131605559b5"), "workflow must bootstrap RFMS/RFMC from the audited commit");
check((ci.match(/pnpm install --frozen-lockfile/g) ?? []).length >= 2, "workflow must use pnpm install --frozen-lockfile");
check((ci.match(/run: corepack enable/g) ?? []).length >= 2, "workflow must enable the packageManager-pinned pnpm via Corepack");
check(!/npm ci|legacy-peer-deps/.test(ci), "workflow must not use npm ci or --legacy-peer-deps (pnpm-workspace.yaml carries the peer rules)");
check(ci.includes("pnpm run check:deps"), "workflow test job must run pnpm run check:deps before build/test");
check(ci.includes("push: false"), "workflow must include a PR-safe Docker smoke build with push: false");
check(ci.includes("load: true"), "workflow must load the PR Docker smoke image into the local daemon");
check(ci.includes("curl -fsS http://localhost:3005/") && ci.includes("curl -fsS http://localhost:3005/rfs-version.json"), "workflow PR Docker smoke must curl / and /rfs-version.json");
check(ci.includes("ghcr.io/reedtrullz/rfs:latest") && ci.includes("ghcr.io/reedtrullz/rfs:sha-${{ github.sha }}"), "workflow must push latest and sha-${{ github.sha }} tags");
check(
  ci.includes("cesium_ion_token=${{ secrets.VITE_CESIUM_ION_TOKEN }}"),
  "workflow Docker build must pass the VITE_CESIUM_ION_TOKEN repo secret as a BuildKit secret mount",
);
check(
  !ci.includes("VITE_CESIUM_ION_TOKEN=${{ secrets."),
  "workflow Docker build must not pass VITE_CESIUM_ION_TOKEN as a build arg",
);
check(ci.includes("IMAGE_REF=ghcr.io/reedtrullz/rfs:sha-${{ github.sha }}"), "deploy must use the immutable sha image ref");
check(!/docker run[^\n]*ghcr\.io\/reedtrullz\/rfs:latest/.test(ci), "deploy must not run mutable latest");
check(ci.includes("curl -fsS https://fly.reidar.tech/"), "workflow must verify the public domain after promotion");
check(ci.includes("https://fly.reidar.tech/rfs-version.json"), "workflow must verify public version metadata");
check(ci.includes("org.opencontainers.image.revision"), "workflow Docker build must include OCI labels");
check(ci.includes("EXPECTED_IMAGE_DIGEST=${{ needs.publish.outputs.image_digest }}"), "deploy must source expected image digest from the publish job output");
check(ci.includes("VERSION_METADATA_PATH") && ci.includes('"imageDigest": "$EXPECTED_IMAGE_DIGEST"'), "deploy must write post-push release metadata containing the immutable image digest");
check(ci.includes('-v "$VERSION_METADATA_PATH:/usr/share/nginx/html/rfs-version.json:ro"'), "deploy must mount post-push release metadata into canary and production containers");
check(ci.includes('grep -F "$EXPECTED_IMAGE_DIGEST"'), "deploy must verify served /rfs-version.json contains the immutable image digest");
check(ci.includes('if ! CANARY_VERSION_JSON="$(curl -fsS "$CANARY_BASE_URL/rfs-version.json")"') && ci.includes('if ! PUBLIC_VERSION_JSON="$(curl -fsS https://fly.reidar.tech/rfs-version.json)"'), "deploy metadata fetch failures must enter cleanup/rollback paths under set -e");
check(!ci.includes("RFS_IMAGE_DIGEST=${{ steps.build.outputs.digest }}"), "workflow must not pass the build output digest back into the same Docker build");
check(ci.includes("PREVIOUS_IMAGE_ID=\"$(docker inspect -f '{{.Image}}' rfs") && ci.includes("PREVIOUS_IMAGE_REF=\"$(docker inspect -f '{{.Config.Image}}' rfs"), "deploy rollback must capture previous image ID and Config.Image fallback");
check(!ci.includes('"$PREVIOUS_IMAGE" || true'), "deploy rollback container start failure must be fatal");
check(ci.includes("PREVIOUS_PUBLIC_COMMIT"), "deploy rollback must capture the previous public version commit before promotion");
check(ci.includes("Rollback public version check failed") && ci.includes("$PREVIOUS_PUBLIC_COMMIT"), "deploy rollback must verify the previous public /rfs-version.json commit after rollback");
check(ci.includes('docker logs --tail=50 rfs_canary') && ci.includes('docker rm -f rfs_canary'), "deploy canary failures must print logs and clean up the canary container");

check(dockerfile.includes("node:22-alpine@sha256:ab07539e0988b63558ff621f5fbe1077054c39d9809112974fb79993949d41cd"), "Dockerfile must pin node:22-alpine by digest");
check(dockerfile.includes("nginx:alpine@sha256:df221db836e1754089190208cee7eeda94f233197056426eda74a43ab1abeac2"), "Dockerfile must pin nginx:alpine by digest");
check(/^RUN apk upgrade --no-cache libcrypto3 libssl3 libxml2 libexpat c-ares curl libcurl libuuid pcre2 tiff libx11(?: |$)/m.test(dockerfile), "Dockerfile must refresh fixed Alpine TLS/XML/network/UUID/PCRE2/tiff/libx11 packages after the pinned nginx base image");
check(/^RUN apk upgrade --no-cache .*\bmusl musl-utils$/m.test(dockerfile), "Dockerfile must upgrade both musl packages for CVE-2026-107891");
check(/^RUN apk upgrade --no-cache .*\bbusybox busybox-binsh ssl_client\b/m.test(dockerfile), "Dockerfile must upgrade busybox, busybox-binsh and ssl_client for CVE-2026-140044");
check(/^RUN apk upgrade --no-cache .*\blibxslt(?: |$)/m.test(dockerfile), "Dockerfile must upgrade libxslt for CVE-2026-87636 and CVE-2026-9947");
check(dockerfile.includes("COPY scripts/bootstrap-rfms-shared.mjs") && dockerfile.includes("RUN node scripts/bootstrap-rfms-shared.mjs") && bootstrapRfmsShared.includes("810fc9652da431eaf8978b85bf4af131605559b5"), "Dockerfile must bootstrap the audited RFMS/RFMC commit");
check(dockerfile.includes("RUN corepack enable") && dockerfile.includes("pnpm install --frozen-lockfile"), "Dockerfile must install with the Corepack-pinned pnpm and a frozen lockfile");
check(dockerfile.includes("COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./"), "Dockerfile must copy the pnpm lockfile and workspace settings before installing");
check(dockerfile.includes("RFS_COMMIT_SHA") && dockerfile.includes("RFS_IMAGE_REF"), "Dockerfile must pass release metadata into the build");
check(dockerfile.includes("USER 101:101"), "Dockerfile runtime stage must run nginx as fixed non-root UID/GID 101:101");
check(dockerfile.includes("COPY --from=builder --chown=101:101 /app/dist"), "Dockerfile must chown static assets for the non-root nginx user");
check(dockerfile.includes("EXPOSE 8080") && dockerfile.includes("http://127.0.0.1:8080/"), "Dockerfile runtime must expose and healthcheck non-privileged port 8080");
check(
  dockerfile.includes('--mount=type=secret,id=cesium_ion_token') && dockerfile.includes('VITE_CESIUM_ION_TOKEN="$(cat /run/secrets/cesium_ion_token'),
  "Dockerfile must expose VITE_CESIUM_ION_TOKEN to the Vite build via a BuildKit secret mount",
);
check(
  !dockerfile.includes("ARG VITE_CESIUM_ION_TOKEN"),
  "Dockerfile must not declare VITE_CESIUM_ION_TOKEN as a build arg",
);

const requiredDockerignoreExclusions = [
  ".git",
  "dogfood-output/",
  "coverage/",
  "test-results/",
  "playwright-report/",
  "docs/reviews/",
  ".env",
  ".env*",
  "*.local",
  "*.log",
  ".DS_Store",
];
for (const pattern of requiredDockerignoreExclusions) {
  check(dockerignoreHasLine(pattern), `.dockerignore must exclude ${pattern}`);
}
const requiredDockerBuildInputs = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "src/",
  "public/",
  "nginx.conf",
  "Dockerfile",
];
for (const pattern of requiredDockerBuildInputs) {
  check(!dockerignoreHasLine(pattern), `.dockerignore must not exclude build input ${pattern}`);
}

check(nginx.includes("listen 8080;"), "nginx.conf must listen on non-privileged port 8080");
check(nginx.includes("client_body_temp_path /tmp/client_temp;") && nginx.includes("proxy_temp_path /tmp/proxy_temp;"), "nginx.conf must put temp paths on tmpfs-compatible /tmp locations");

const requiredSecurityHeaders = [
  'add_header X-Content-Type-Options "nosniff" always;',
  'add_header Referrer-Policy "strict-origin-when-cross-origin" always;',
  'add_header Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=()" always;',
  'add_header X-Frame-Options "DENY" always;',
  'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;',
];
for (const header of requiredSecurityHeaders) {
  const occurrences = nginx.match(new RegExp(header.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? [];
  check(occurrences.length >= 2, `nginx.conf must set ${header} at server and /assets levels with always`);
}
check(!/Cross-Origin-Opener-Policy|Cross-Origin-Embedder-Policy/.test(nginx), "nginx.conf must not set COOP/COEP headers");

const hardenedRunFlags = [
  "--read-only",
  "--cap-drop ALL",
  "--security-opt no-new-privileges",
  "--tmpfs /var/cache/nginx:rw,noexec,nosuid,size=16m,uid=101,gid=101,mode=755",
  "--tmpfs /var/run:rw,noexec,nosuid,size=4m,uid=101,gid=101,mode=755",
  "--tmpfs /tmp:rw,noexec,nosuid,size=16m,uid=101,gid=101,mode=1777",
  "--pids-limit 128",
  "--user 101:101",
  "--memory 256m",
  "--cpus 1.0",
];
for (const flag of hardenedRunFlags) {
  check(ci.includes(flag), `workflow docker runs must include ${flag}`);
}
check((ci.match(/127\.0\.0\.1:3005:8080/g) ?? []).length >= 2 && ci.includes("127.0.0.1::8080"), "workflow smoke/deploy runs must map host ports to container port 8080");
check(ci.includes("docker port rfs_canary 8080/tcp") && ci.includes('if [ -z "$CANARY_PORT" ]'), "deploy must discover and validate Docker's dynamically allocated canary loopback port");
check(!ci.includes("127.0.0.1:3004:8080"), "deploy must not reuse Handleplan's reserved host port 3004 for the RFS canary");

check(!/host_key_checking\s*=\s*false/i.test(ansibleCfg), "ansible.cfg must not disable host key checking");
check(/host_key_checking\s*=\s*true/i.test(ansibleCfg), "ansible.cfg should explicitly enable host key checking");
check(ansibleCfg.includes("UserKnownHostsFile=inventory/known_hosts") || inventory.includes("UserKnownHostsFile=inventory/known_hosts"), "Ansible SSH config must use inventory/known_hosts");
check(inventory.includes("StrictHostKeyChecking=yes") || ansibleCfg.includes("StrictHostKeyChecking=yes"), "Ansible SSH config must enforce StrictHostKeyChecking=yes");
check(existsSync(resolve(root, "inventory/known_hosts")), "inventory/known_hosts must exist");
check(read("inventory/known_hosts").includes("198.23.137.16 ssh-ed25519"), "inventory/known_hosts must contain the VPS host key scan");
check(playbook.includes("image_ref") && playbook.includes("ghcr.io/reedtrullz/rfs:sha-"), "Ansible deploy must accept/use an immutable image_ref");
check(playbook.includes("https://{{ public_domain }}/") && playbook.includes("rfs-version.json"), "Ansible deploy must verify public domain and version metadata");
check(playbook.includes("previous_image") && playbook.includes("Rollback"), "Ansible deploy must include a rollback path");
check(playbook.includes("existing_prod.container.Image | default(existing_prod.container.Config.Image"), "Ansible rollback must prefer the previous image ID over Config.Image");
check(playbook.includes("host_port: '3005'"), "Ansible production host port must stay aligned with public proxy port 3005");
check(playbook.includes("container_port: '8080'"), "Ansible deploy must target the hardened nginx container port 8080");
check(playbook.includes("127.0.0.1::{{ container_port }}"), "Ansible canary must request a dynamically allocated loopback port");
check(playbook.includes("canary_info.container.NetworkSettings.Ports") && playbook.includes("canary_port_bindings[0].HostPort"), "Ansible must inspect and use the dynamically allocated canary port");
check(!playbook.includes("3004"), "Ansible must not reserve fixed host port 3004 for the RFS canary");
check(countMatches(playbook, /127\.0\.0\.1:\{\{ host_port \}\}:\{\{ container_port \}\}/g).length >= 2, "Ansible production and rollback must bind the public loopback host port to container port 8080");
check(countMatches(playbook, /user:\s*'101:101'/g).length >= 3, "Ansible canary, production, and rollback must run as UID/GID 101:101");
check(countMatches(playbook, /read_only:\s*true/g).length >= 3, "Ansible canary, production, and rollback must use read_only containers");
check(countMatches(playbook, /cap_drop:\s*\n\s+- ALL/g).length >= 3, "Ansible canary, production, and rollback must drop all Linux capabilities");
check(countMatches(playbook, /security_opts:\s*\n\s+- no-new-privileges/g).length >= 3, "Ansible canary, production, and rollback must set no-new-privileges");
for (const tmpfsMount of [
  "/var/cache/nginx:rw,noexec,nosuid,size=16m,uid=101,gid=101,mode=755",
  "/var/run:rw,noexec,nosuid,size=4m,uid=101,gid=101,mode=755",
  "/tmp:rw,noexec,nosuid,size=16m,uid=101,gid=101,mode=1777",
]) {
  check(countMatches(playbook, new RegExp(tmpfsMount.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")).length >= 3, `Ansible canary, production, and rollback must mount tmpfs ${tmpfsMount}`);
}
check(countMatches(playbook, /pids_limit:\s*128/g).length >= 3, "Ansible canary, production, and rollback must set pids_limit 128");
check(countMatches(playbook, /memory:\s*'256m'/g).length >= 3, "Ansible canary, production, and rollback must set 256m memory limit");
check(countMatches(playbook, /cpus:\s*1\.0/g).length >= 3, "Ansible canary, production, and rollback must set 1.0 CPU limit");
check(countMatches(playbook, /log_driver:\s*'json-file'/g).length >= 3, "Ansible canary, production, and rollback must use json-file logs");

check(existsSync(resolve(root, "scripts/write-version-metadata.mjs")), "release metadata generator script must exist");
check(packageJson.scripts?.build === "tsc -b && vite build && node scripts/write-version-metadata.mjs dist/rfs-version.json", "build must write release metadata into dist after Vite build");
check(read("scripts/write-version-metadata.mjs").includes('argv[2] ?? "dist/rfs-version.json"'), "release metadata generator must default to dist/rfs-version.json and accept an output path argument");
check(read("scripts/write-version-metadata.mjs").includes("RFS_REQUIRE_IMAGE_DIGEST"), "release metadata generator must support a release-mode guard that rejects unknown image digests");
check(!existsSync(resolve(root, "public/rfs-version.json")), "public/rfs-version.json must not be tracked or generated in the source tree");

check(branchProtectionRunbook.includes("Do not run mutation commands unless the user gives explicit current authorization"), "branch-protection runbook must require explicit authorization before remote mutations");
check(branchProtectionRunbook.includes("secret-scan") && branchProtectionRunbook.includes("deploy"), "branch-protection runbook must document required release-governance checks");
check(branchProtectionChecker.includes("allow_force_pushes") && branchProtectionChecker.includes("allow_deletions") && branchProtectionChecker.includes("enforce_admins"), "branch-protection checker must verify admins, force-push, and deletion policy");
check(releaseCloseoutRunbook.includes("Pushed is not deployed") && releaseCloseoutRunbook.includes("CI green is not live"), "release-closeout runbook must preserve pushed/CI/live non-claim boundaries");
check(releaseCloseoutRunbook.includes("check-exact-sha-release.mjs") && releaseCloseoutRunbook.includes("rfs-version.json"), "release-closeout runbook must document exact-SHA live metadata verification");
check(exactShaReleaseChecker.includes("status === 'completed'") && exactShaReleaseChecker.includes("conclusion === 'success'"), "exact-SHA release checker must require completed/success GitHub Actions status");
check(exactShaReleaseChecker.includes("live.commit") && exactShaReleaseChecker.includes("live.version") && exactShaReleaseChecker.includes("imageDigest"), "exact-SHA release checker must verify live commit/version/image digest metadata");

if (failures.length > 0) {
  stderr.write("release hardening checks failed:\n");
  for (const failure of failures) stderr.write(`- ${failure}\n`);
  exit(1);
}

stdout.write("release hardening checks passed\n");
