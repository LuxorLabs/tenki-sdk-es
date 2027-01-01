# @luxorai/sandbox

TypeScript SDK for [Luxor Sandbox](https://luxor.ai/docs/sandbox/sdk), programmatic cloud sandboxes for AI agents on Luxor Agent Cloud.

## Install

```bash
npm install @luxorai/sandbox
```

Requires Node.js 22 or newer. Bun 1.3 or newer also works.

> This package was published as `@tenkicloud/sandbox`. That name keeps working and
> publishes the same code at the same version, and `TenkiSandbox` remains an alias
> of `LuxorSandbox`.

## Streaming without retaining output

Pass `{ streamOnly: true }` to `session.run(argv, options)` to receive stdout and stderr chunks without retaining them in the final result.
Consume both readable streams while the command runs.
Streaming-only mode bounds each unread output queue and pauses the producer when that queue is full until its reader frees capacity.
Waiting without consuming stdout and stderr can block completion.
Cancel an unused readable stream with `proc.stdout.cancel()` or `proc.stderr.cancel()`, or pass an `AbortSignal` to abandon the run.
Awaiting the handle still returns exit status, timing, and disk metadata, with empty stdout and stderr.
The default remains output collection, including `session.exec(...)`.

## Releasing a session handle

Call `session.release()` after finishing active commands to stop credential renewal and free this handle's local data-plane connection while the sandbox keeps running.
Release is idempotent and prevents `await using` disposal from terminating the sandbox.
The released handle cannot start new data-plane operations; use `client.get(session.id)` to obtain another handle.
An explicit `session.close()` still terminates the sandbox after release.
Release does not close the shared SDK client.

## Quick Start

```typescript
import { LuxorSandbox } from "@luxorai/sandbox";

const sandbox = new LuxorSandbox(); // reads LUXOR_AUTH_TOKEN
// create() waits by default via a single server-held request and returns a
// run-ready sandbox with data-plane access primed.
const session = await sandbox.create({
  cpuCores: 2,
  memoryMb: 4096,
});

try {
  const result = await session.run(["echo", "hello"]);
  console.log(result.exitCode); // 0
} finally {
  await session.close();
}
```

`Session` also implements `AsyncDisposable`, so `await using` works in runtimes that support explicit resource management.

### Tailnet attachment

Use `TailnetAuthKey` so string, JSON, and Node debug formatting redact the credential.
`waitForOnline` keeps the session in creation until Luxor verifies the registered node.

```typescript
import { LuxorSandbox, TailnetAuthKey } from "@luxorai/sandbox";

const session = await new LuxorSandbox().create({
  tailnet: {
    authKey: new TailnetAuthKey(process.env.TAILNET_AUTH_KEY!),
    tags: ["tag:sandbox"],
    exposePorts: [3000],
    exposedPorts: [{ port: 6081, protocol: "udp" }],
    acceptRoutes: true,
    waitForOnline: true,
  },
});
console.log(session.tailnetStatus?.state, session.tailnetStatus?.fqdn);
```

The direct key is write-only and never appears on `Session`.
The server may reject options from later milestones, including wake-on-connect and recreate-on-resume.

## Authentication

Pass an API key or service token starting with `lx_` (`tk_` is still accepted) explicitly, or set `LUXOR_AUTH_TOKEN` or `LUXOR_API_KEY` (`TENKI_AUTH_TOKEN` and `TENKI_API_KEY` are still read when no `LUXOR_*` token is set). Every `LUXOR_*` variable takes precedence over its `TENKI_*` equivalent:

```typescript
const sandbox = new LuxorSandbox({ authToken: "lx_..." });
```

`apiKey` is an alias for `authToken`. If both are supplied, `authToken` wins.
Set `baseUrl`, `LUXOR_API_ENDPOINT` or `LUXOR_API_URL` to point the client at another API host such as `https://api.luxor.ai`;
`TENKI_API_ENDPOINT` and `TENKI_API_URL` are still read when no `LUXOR_*` URL is set.
Blank or whitespace-only values count as absent.
`LUXOR_API_KEY` is only used when it starts with `lx_` or `tk_`; any other value is ignored.

The credential determines the Workspace automatically; ordinary Sandbox calls do not require a Workspace ID.

### Migrating to v0.7.0

Version 0.7.0 removes the generated workspace settings and pause-retention RPCs.
Use `getUsage()` for read-only workspace usage and limit data. Its shared
concurrency entry now uses the `max_concurrent_jobs` key.

### Migrating to v0.6.0

Version 0.6.0 removes `ClientOptions.cookieName` and support for Ory session
tokens and browser cookie values. Pass an `lx_` API key or service token through
`authToken`; the SDK sends it as an `Authorization: Bearer` credential.

## Sessions

```typescript
const session = await sandbox.create({
  name: "my-sandbox",
  cpuCores: 4,
  memoryMb: 8192,
  diskSizeGb: 10,
  allowInbound: true,
  allowOutbound: true,
  env: { NODE_ENV: "production" },
  metadata: { purpose: "ci" },
  tags: ["ci"],
  cloneRepoUrl: "https://github.com/org/repo",
  githubToken: process.env.GITHUB_TOKEN,
  sticky: true,
});

await session.refresh();
await session.extend(10 * 60 * 1000);
await session.update({ name: "renamed", tags: ["ci", "kept"] });
await session.pause();
await session.resume();
await session.close();
```

`idleTimeoutMinutes` is deprecated and ignored: sandboxes do not auto-pause on
idle. Use `maxDurationMs`, or `session.pause()` to pause explicitly.

Without `maxDurationMs`, a session times out 30 minutes after creation;
activity does not extend it. `maxDurationMs` at create, or
`session.update({ sticky: false, maxDurationMs })`, is capped at 24 hours and
returns `MAX_DURATION_CAPPED`. One `session.extend()` call adds at most 24
hours; a longer request is truncated without a warning. `session.extend()` can
be called repeatedly; total lifetime is not capped. At timeout, a used session
is paused and kept for its pause retention; a never-used or tailnet-attached
session is terminated.

`pauseRetentionMs` sets how long a paused session is kept resumable. It must be
at most the workspace's pause retention limit, which is also the default when
unset; a larger value is rejected with `InvalidArgument`.

`sticky: true` discards `maxDurationMs` and runs the session until it is
terminated. Manual pause and resume do not clear sticky. The returned
`session.warnings` array retains the structured warning. By default,
`LuxorSandbox` writes each warning to `console.warn`. Set `warningHandler` to
route warnings through your logger, or pass `null` to suppress emission:

```typescript
const sandbox = new LuxorSandbox({
  warningHandler: (warning) => process.emitWarning(warning.message),
});

const session = await sandbox.create({ sticky: true, maxDurationMs: 60 * 60 * 1000 });
if (session.warnings[0]?.code === "STICKY_OVERRIDES_MAX_DURATION") {
  console.log("maxDurationMs was discarded");
}
```

Create from an image or snapshot:

```typescript
await sandbox.create({ image: "workspace/name:tag" });
await sandbox.create({ snapshotId: "snap_..." });
```

### Durable pause

`pause()` resolves once the session is `PAUSED`: the memory checkpoint is on the host and the RBD rootfs image is finalized.
Ceph and R2 replication continue in the background after it resolves.
It submits the pause like `pauseAsync()` and then waits like `waitPaused()`, so a slow pause does not hold a request open.
It throws `PauseFailedError` if a verified rollback restores `RUNNING`.
`pauseAsync()` returns after the service durably accepts the request and moves the session to `PAUSING` on a node that supports asynchronous pause.
Acceptance does not mean the VM has stopped, so call `waitPaused()` before resuming or relying on the checkpoint.
`waitPaused()` resolves at `PAUSED` and throws `PauseFailedError` if a verified rollback restores `RUNNING`.
Pass `0` as `timeoutMs` to wait until an abort signal cancels the call.

A `LOCAL_READY` pause snapshot resumes on the host that captured it.
`DURABLE_CEPH` snapshots can resume on a capability-matched host in the same datacenter while R2 replication continues.
`DURABLE` snapshots are portable to eligible hosts.

`snapshot.durabilityState` reports which of these a snapshot has reached.
`sandbox.waitForSnapshotDurable(snapshotId)` resolves once it is `DURABLE`.
It throws `SnapshotNotDurableError` if the upload ends without getting there, and `SnapshotFailedError` if the snapshot itself failed.

### Resume

File operations and commands (`run`, `exec`, and `stream`) automatically resume a paused sandbox before starting.
Concurrent calls on the same handle share the resume. Resuming restarts compute billing.
Set `new LuxorSandbox({ autoResume: false })` to keep the paused-state error.
If another client pauses the sandbox, call `await session.refresh()` or get a fresh handle with `await client.get(session.id)` before using it.

`resume()` resolves once the session is `RUNNING`, so the next call can use it right away.
It throws `ResumeFailedError` with the restore error if the session falls back to `PAUSED`.
If the call's deadline passes first, it throws `ResumeWaitTimeoutError`; the resume may still land, so call `waitResumed()` to keep waiting.
Calling `resume()` on a session that is already `RESUMING` joins that resume instead of failing.
`resumeAsync()` returns once the service accepts the resume, usually with the session in `RESUMING`.
Call `waitResumed()` before running commands.
It resolves at `RUNNING`, throws `ResumeFailedError` if the resume fails, and throws `ResumeWaitTimeoutError` after the timeout.

```typescript
await session.resumeAsync();
await session.waitResumed();
```

### What survives a pause

Pause captures the VM's full memory, not only its disk: a resumed session is the
same running machine, not a reboot. Processes keep their PIDs and their in-memory
state, and the guest clock stops for the duration of the pause.

`/tmp` is cleared across a pause. Keep durable state under `/home/tenki`, which
is preserved.

The kernel boot ID (`/proc/sys/kernel/random/boot_id`) changes on every resume,
so it can't tell a resume from a restart. Memory-backed paths such as `/dev/shm`
survive a pause but not a restart, so a token written there can.

While a session is paused it serves no traffic: preview requests return `404`
until it resumes. The client connection itself is not dropped — a held
keep-alive connection returns `200` again after resume — so treat a paused
session as unavailable rather than disconnected.

SSH is different: a held transport fails on use while paused and does not
recover after resume, so reconnect rather than retry on it. A fresh
connection succeeds as soon as the session is `RUNNING` again.

```typescript
async function text(cmd: string): Promise<string> {
  const result = await session.exec(["bash", "-lc", cmd]);
  return new TextDecoder().decode(result.stdout).trim();
}

await text("echo hello > ~/marker");
await text("setsid nohup sleep 3600 >/dev/null 2>&1 </dev/null &");
const pid = await text("pgrep -n sleep");

await session.pause();
await session.resume();

console.log(await text("cat ~/marker")); // "hello" - the marker file survived
console.log(await text(`kill -0 ${pid} && echo alive`)); // "alive" - same process, same memory
```

## Commands

```typescript
const proc = session.run(["npm", "test"], { cwd: "app", env: { CI: "true" } });

const reader = proc.stdout.getReader();
try {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    process.stdout.write(value);
  }
} finally {
  reader.releaseLock();
}

const result = await proc;
console.log(result.exitCode);
```

`exec` takes argv either as a command plus `options.args` or as a single array:

```typescript
await session.exec("sh", { args: ["-c", "echo hi"] });
await session.exec(["sh", "-c", "echo hi"]); // equivalent
```

For simple commands, you can await `run` directly:

```typescript
const result = await session.run(["echo", "hello"]);
console.log(new TextDecoder().decode(result.stdout));
```

Process `cwd` values follow the guest contract: relative paths are normalized
under the sandbox guest workdir (`/home/tenki` by default), absolute paths are
used unchanged, and missing or non-directory targets fail before the process
starts.

`cwd` sets the spawned process's directory. A login shell (`bash -lc`) sources
the guest's startup files first, so a `cd` in `~/.bashrc` or `~/.profile` runs
before your command and wins over `cwd`; use `bash -c` when the directory must
hold.

### Running as another user

Commands run as the session user. Set `user` to run one as another guest
account: the guest resolves the name in its own account database and runs the
command with that account's uid, groups, `HOME`, `USER` and `LOGNAME`, so
`user: "root"` gets uid 0 with full capabilities. A name the guest does not have
fails the command instead of falling back to the session user, and a sandbox
whose host or guest agent predates it refuses the command
instead of running it as the session user. The command starts in the sandbox workdir unless
you pass `cwd`, as any command does, and a directory the account cannot enter fails the command.
`privileged: true` instead runs as root with the session user's environment; prefer `user: "root"` unless you need that.

```typescript
const result = await session.exec("sh", { args: ["-lc", "id -u && apt-get install -y jq"], user: "root" });
```

File calls take the same user: `user` on a read, write, their streams, stat, mkdir, remove or list
acts with that account's exact permissions, so it reaches whatever the account can and nothing more, and files it
creates are owned by it. Relative paths resolve against the sandbox workdir. Replacing an existing file needs write
permission on that file and keeps its permission bits; writes never follow a final symlink and never set setuid,
setgid or sticky bits. A sandbox whose host or guest agent predates it refuses the call before sending it.

```typescript
await session.writeFile("/home/alice/notes.txt", "hi", { user: "alice" });
```

### Timeouts and cancellation

Commands are unbounded by default. Pass `timeoutMs` for a budget, or a `signal`
to cancel.

The budget is enforced by the guest-agent, which signals the process on expiry
(`SIGTERM`, escalating to `SIGKILL`) and reports the run as timed out. That is
**not** an exception — it resolves with `status: "TIMED_OUT"`, carrying the output
captured before the budget expired:

```typescript
const result = await session.exec("bash", { args: ["-lc", "npm ci"], timeoutMs: 120_000 });
if (result.status === "TIMED_OUT") {
  // result.reason is "timeout", or "grace_timeout" when the guest could not reap
  // the process. Partial output usually shows where it stalled.
  console.error(result.reason, new TextDecoder().decode(result.stdout));
}
```

Aborting **is** an exception — the call rejects with the signal's reason:

```typescript
const controller = new AbortController();
const pending = session.exec("bash", { args: ["-lc", "make build"], signal: controller.signal });
controller.abort();
```

The guest caps the request at its own configured maximum command timeout, and
older guest-agents accept `timeoutMs` but ignore it, leaving the run unbounded.

### Output size

`exec` keeps all output by default. Pass `maxOutputBytes` to keep only the first
that many bytes of each of stdout and stderr. The command keeps running and the
rest of its output is read and dropped; `onOutput` and `stream` still receive every chunk.
`stdoutTruncated` and `stderrTruncated` report whether anything was dropped:

```typescript
const result = await session.exec(["bash", "-lc", "make test"], { maxOutputBytes: 1024 * 1024 });
if (result.stdoutTruncated) console.warn("stdout was cut at 1 MiB");
```

A negative or non-integer `maxOutputBytes` throws `InvalidArgumentError` before the command starts.

### Background processes and long-running services

A command returns when its **stdout and stderr reach EOF**, not when the shell
exits. A backgrounded process inherits both streams and holds them open, so this
waits for the server rather than the shell:

```typescript
// Hangs: the server inherits stdout/stderr.
await session.exec("sh", { args: ["-lc", "python3 -m http.server 3000 &"] });
```

Redirect **both** streams to detach it:

```typescript
await session.exec("sh", { args: ["-lc", "python3 -m http.server 3000 >/home/tenki/http.log 2>&1 &"] });
```

Redirecting only stdout is not enough — stderr still holds the stream open — and
`nohup` does not help, because it blocks `SIGHUP` rather than stream inheritance.
This is standard POSIX behavior, the same as Node's own `child_process.exec`.

To keep hold of a service instead, use `session.run()` and read from the handle
rather than awaiting it; for services you always want running, start them from a
template `startCmd` instead.

That last option is the durable one. Every exec child runs inside the
guest-agent's own systemd cgroup, so a guest-agent restart kills it, and `nohup`
does not change that. Pause and resume restore VM memory, so a backgrounded
process does survive a pause with the same PID — which makes an ad-hoc service
look more durable than it is. Anything load-bearing belongs in a template start
command with a readiness probe.

### Stopping a process

`signal()` and `kill()` enqueue a signal frame and resolve immediately — they do
**not** wait for the process to die, matching Node's `child_process.kill()`.
Awaiting the handle is what resolves once the process has actually exited:

```typescript
const proc = session.run(["sleep", "3600"]);
await proc.signal("SIGTERM"); // resolves once the frame is queued
const result = await proc; // resolves once the process has exited
console.log(result.signal); // "terminated"
```

`result.signal` carries the guest's own name for the signal, not the name you
passed: SIGTERM reports `"terminated"` and SIGKILL reports `"killed"`. Compare
against those values, not against `"TERM"`/`"KILL"`.

Signalling before the guest acknowledges the spawn is safe: the SDK may still be
retrying the stream open, and a signal queued during that window is replayed onto
the replacement stream rather than being dropped.

`kill()` takes no argument and always sends SIGKILL; use `signal(name)` for
anything else. Only `KILL`, `TERM`, `INT`, `HUP`, `USR1` and `USR2` are
supported (with or without the `SIG` prefix), and **any unrecognized name is
silently sent as SIGTERM** — a typo like `signal("SIGTRM")` stops the process
gracefully instead of throwing, and so does `signal("unspecified")`, which is a
harmless no-op in the Python SDK. (Python raises `ValueError` for unknown names
instead.) Signalling a process that has already exited is a no-op, not an error,
so the result of `signal()`/`kill()` is best-effort by design.

Process lifetime is bound to the Run stream, not to the handle. Once that stream
tears down — the connection breaks, or the edge times the idle connection out
(~30s) — the platform sends SIGTERM, escalates to SIGKILL after 5s if the process
is still alive, and reaps it within 10s.

Dropping the handle does **not** close the stream on its own: the outbound queue
is closed only once the result settles. An abandoned process can keep running,
and one that keeps writing output keeps its own stream alive indefinitely. To
stop a process, signal it and await the handle rather than abandoning it. There
is no reattach — a caller that loses the handle must respawn.

## Files

Simple helpers:

```typescript
await session.writeFile("/tmp/config.json", '{"key":"value"}');
const data = await session.readFile("/tmp/config.json");
console.log(new TextDecoder().decode(data));
```

Filesystem API:

```typescript
await session.fs.mkdir("/tmp/example");
await session.fs.stat("/tmp/example");
const entries = await session.fs.list("/tmp");
await session.fs.remove("/tmp/example");
```

### Upload reliability

On supported sandboxes, `fs.writeStream`, `writeFileStream`, and `writeFile` above 32 MiB
retry interrupted parts within the same upload. This applies to default-user writes that
replace the file. The sandbox publishes the file once all parts arrive.

The client defaults are `uploadIdleTimeoutMs: 30000` and `uploadRetries: 2`.
Retries wait 0.5 s, then twice as long each time, up to 5 s. Set retries to zero to disable automatic retries. An upload that stops making progress
while it sends data or waits for the sandbox raises `UploadStalledError`; time spent waiting for your next
chunk from the source stream does not count. If the session reaches its lifetime during the upload,
the SDK reports `UploadSessionExpiredError`. Uploads do not extend the session lifetime.
While the SDK waits for the sandbox to acknowledge data it has sent, the idle timeout also
allows for the size of that data, so a slow connection does not count as a stall.

### Disk space

The root disk defaults to 5 GiB and holds the base image as well as your work, so a fresh
sandbox already reports around 56% used. It is fixed at create time and cannot be grown in
place — pass `diskSizeGb` (5–100) to `create` if you need more. Budget for it before a
large install.

Every `ExecResult` carries `disk`. `isDiskExhausted(result.disk)` reports whether the
sandbox ran out of space at any point during the command — check it even when the command
exited 0, since npm reports `ENOSPC` as a warning and still exits successfully with a
broken install.

## Networking

`allowInbound` and `allowOutbound` both default to `true`, so a session reaches the internet and can expose
ports without passing either option. They are create-time settings and cannot be changed on an existing
session; `session.inboundEnabled` / `session.outboundEnabled` report what a session was created with.

### Egress allowlist

Restrict outbound access with `allowDomains` and `allowCidrs`. A session that may only reach PyPI:

```typescript
const session = await client.create({
  allowDomains: ["pypi.org", "*.pypi.org", "files.pythonhosted.org"],
});
```

`allowOutbound: false` still blocks everything, regardless of `allowDomains`/`allowCidrs`.
The allowlist is checked against the names the sandbox resolves, the TLS server name (SNI), and the plaintext HTTP `Host`.
`*.example.com` matches one subdomain label and `**.example.com` matches subdomains at any depth; neither matches `example.com` itself.
Connections can only reach addresses that an allowed name resolved to or that fall in an allowed CIDR; traffic to an allowed CIDR is not inspected unless the sandbox uses outbound secret injection.
UDP port 443 (HTTP/3, QUIC) is blocked for sandboxes with a domain allowlist, so clients fall back to HTTPS over TCP.
Unless the sandbox uses outbound secret injection, HTTPS is not decrypted, so another site on the same CDN as an allowed name can be reached by sending its name in the encrypted `Host` header.
Without HTTPS interception, other ports remain open to addresses an allowed name resolves to.
Read the allowlist back from `session.egress`.

### Restricted network

New sessions in a workspace that hasn't purchased credits can only reach a list of common developer services (package registries, Git hosting, container registries, AI model providers) on TCP ports 80, 443 and 22.
Creating one returns a `RESTRICTED_NETWORK` warning, and `session.networkMode` is `"RESTRICTED"` with `session.networkRestrictionReason` `"NEVER_PURCHASED"`; otherwise `networkMode` is `"FULL"`.
`allowDomains` narrows that list: domains outside it are dropped, and create fails when none remain. `allowCidrs` is rejected.
`session.egress` still returns only the allowlist you passed.
To get full network access, purchase credits and create a new session.

### Inspecting HTTPS requests

With `interceptHttps: true`, the egress proxy terminates the session's HTTPS with a managed CA the guest trusts, and a request whose `Host` differs from the TLS server name gets 421.
It requires `allowDomains`.
The `httpRules` then decide which requests pass: each HTTP request must match one rule's domains, methods and path, or it gets 403 `egress_http_rule_denied`.
Domains use the allowlist grammar plus `*`, empty methods match any method, and the path is exact, a prefix, or an RE2 regex that must match the whole escaped path (the query is not matched).
Without rules, every request to an allowed domain passes.

Read-only access to package registries, plus `git clone` (but not `git push`) from GitHub:

```typescript
const session = await client.create({
  allowDomains: ["github.com", "codeload.github.com", "pypi.org", "files.pythonhosted.org"],
  interceptHttps: true,
  httpRules: [
    { domains: ["github.com", "codeload.github.com", "pypi.org", "files.pythonhosted.org"], methods: ["GET", "HEAD"] },
    { domains: ["github.com"], methods: ["POST"], pathRegex: "^/[^/]+/[^/]+(\\.git)?/git-upload-pack$" },
  ],
});
```

With interception enabled, public traffic is limited to TCP 80/443 through the proxy.
Other public ports and protocols are blocked by default.
Interception speaks HTTP/1.1 only, and WebSocket upgrades get 501.
Git smart HTTP, pip, npm, cargo, Go modules and Maven all work over HTTP/1.1.
The CA is installed at `/usr/local/share/ca-certificates/tenki-egress.crt` and added to the system bundle; unless you set them, `NODE_EXTRA_CA_CERTS` points at the CA and `SSL_CERT_FILE` and `REQUESTS_CA_BUNDLE` at the system bundle.
The JVM reads none of those: for Maven or Gradle, import the CA into the JVM truststore (`keytool -importcert -cacerts -noprompt -alias tenki-egress -file /usr/local/share/ca-certificates/tenki-egress.crt`) or pass a truststore that has it through `JAVA_TOOL_OPTIONS`.

### Additional public ports

Use `allowedPorts` to allow extra TCP ports with HTTPS interception enabled.
The policy accepts up to 64 ports from 1 to 65535.
Destination and workspace restrictions still apply; ports 80/443 always use the proxy, and DNS stays on the controlled resolver.
Additional ports bypass HTTP inspection, so allowing port 22 permits Git over SSH, including pushes.
Tailnet traffic and internal services keep their existing access rules.

```typescript
const session = await client.create({
  allowDomains: ["github.com"],
  interceptHttps: true,
  allowedPorts: [22],
});
```

### Named egress policies

Save a policy once per workspace, from the SDK or with `luxor sandbox egress-policies create`:

```typescript
const policy = await client.createEgressPolicy("registries", {
  allowDomains: ["github.com", "pypi.org", "files.pythonhosted.org"],
  interceptHttps: true,
  httpRules: [{ domains: ["*"], methods: ["GET", "HEAD"] }],
});
```

`getEgressPolicy`, `listEgressPolicies`, `updateEgressPolicy` and `deleteEgressPolicy` take a name or ID; update and delete need the current `revision` and fail with `Aborted` when another change landed first.
Then pin policies by name:

```typescript
const session = await client.create({
  egressPolicies: ["registries", "github-read"],
  allowDomains: ["api.example.com"],
});
```

The server merges the named policies with the inline options: domains, CIDRs and additional ports are combined, HTTPS interception is on if any of them asks for it, and the HTTP rules are concatenated.
The merged policy must pass the same checks and limits as an inline one.
An unknown name fails the create with `NotFound` naming every missing policy.
The session keeps the merged copy, so editing or deleting a named policy later does not change it.
`session.egress.policyNames` reads the pinned names back, and the other fields of `session.egress` hold the merged policy.

Expose a sandbox port:

```typescript
const port = await session.exposePort(3000, { ttlMs: 60 * 60 * 1000, slug: "my-preview" });
console.log(port.previewUrl);

const ports = await session.listExposedPorts();
await session.unexposePort(3000);
```

Dial from your program into the sandbox:

```typescript
const conn = await session.dial("/var/run/docker.sock");
// conn has Web Streams: { readable, writable }.
```

Expose a local host port to the sandbox:

```typescript
const tunnel = await session.resilientHostPortTunnel("127.0.0.1", 3000, {
  sandboxPort: 8080,
});

const [address, port] = tunnel.endpoint();
await tunnel.close();
```

## Git

```typescript
await session.git.clone("https://github.com/org/repo", { depth: 1, directory: "/home/tenki/repo" });
await session.git.checkout("feature-branch");
const diff = await session.git.diff({ base: "main", head: "HEAD" });
const log = await session.git.log({ maxCount: 10 });
await session.git.fetchPR(42, { remote: "origin", directory: "/home/tenki/repo" });
```

## Snapshots

```typescript
const snapshot = await sandbox.createSnapshotAndWait(session.id, {
  name: "after-setup",
  expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
});

const restored = await sandbox.create({ snapshotId: snapshot.id });
```

`session.snapshot()` is the same call from the session, with no session ID to pass. It resolves once the snapshot is `READY`.
With `{ wait: false }` it returns as soon as the create is accepted, while the snapshot is still `CREATING`.
`waitTimeoutMs` (5 minutes by default) and `signal` bound or cancel the wait; neither cancels a snapshot that was already accepted.

```typescript
const snapshot = await session.snapshot({ name: "after-setup" });
```

### Forking a session

`session.fork()` snapshots a running session and starts new sessions that continue from its memory and disk while the source keeps running.
Each child inherits the source's size, network policy, lifetime settings and tags, and carries `fork_of_session_id` and `fork_snapshot_id` metadata.
`count` accepts 1 to 10 and defaults to 1.
Children are named `<namePrefix>-1` to `<namePrefix>-N`, and an unset prefix derives one from the source name.
`wait: true` resolves once every child is `RUNNING`.

```typescript
import { ForkFailedError } from "@luxorai/sandbox";

try {
  const children = await session.fork({ count: 3, namePrefix: "trial", wait: true });
  console.log(children.map((child) => child.name)); // trial-1, trial-2, trial-3
} catch (err) {
  // Children created before the failure keep running.
  if (err instanceof ForkFailedError) console.log(err.snapshotId, err.sessions.length);
  throw err;
}
```

The fork snapshot is a regular snapshot that counts toward snapshot storage.
A session with attached volumes cannot be forked, because the children would need the source's volume images and only the source can use them.
Detach the volumes first.
Delete it once every session started from it has terminated.

## Registry

```typescript
const published = await sandbox.publishRegistryImage({
  fromSnapshotId: snapshot.id,
  workspaceId: "ws_...",
  name: "my-image",
  tag: "latest",
  visibility: "private",
});

const resolved = await sandbox.resolveRegistryRef("my-image:latest");
const next = await sandbox.create({ image: resolved.resolvedRef });

// Only untagged, non-latest, unshared versions can be deleted.
await sandbox.deleteRegistryImageVersion(
  "01900000-0000-7000-8000-000000000001",
  "01900000-0000-7000-8000-000000000002",
);
```

## Templates

Templates are typed, immutable recipes built into private digest-addressed images. `TemplateSpec` is a fluent immutable builder: every method returns a new spec, and `copy` sources are relative to the build context: a Git checkout (`withGitContext`) or a local directory uploaded when the template is created or updated.

```typescript
import { TemplateSpec } from "@luxorai/sandbox";

const spec = new TemplateSpec() // or .fromTemplate(parent) / .fromSnapshot(snapshot)
  .withGitContext({ repo: "https://github.com/acme/node-api", ref: "main" })
  .run("npm ci", { name: "Install dependencies" })
  .runtimeEnv({ NODE_ENV: "production" })
  .startArgs(["npm", "start"], {
    runAt: "boot",
    readyWhen: [{ http: "http://localhost:3000/health" }],
  });

const violations = spec.validate(); // local [{ field, message }]; the server stays authoritative

const template = await sandbox.createTemplate({
  name: "node-api",
  spec,
});
```

Without `withGitContext`, `copy` sources are read from the current directory. `withLocalContext({ dir, paths, ignore })` picks another directory, and only the copied paths are uploaded, minus anything matched by the directory's `.dockerignore`, `.luxorignore` or `ignore` rules. A workspace reuses an uploaded archive by its SHA-256 digest. Different SDKs can produce different archives for the same files and upload them separately. The directory may itself be a symlink, but symlinks in it that lead outside are refused. `uploadTemplateContext` uploads ahead of time and `withUploadedContext(sha256)` reuses the result.

```typescript
const appSpec = new TemplateSpec()
  .fromContainerImage("node:22")
  .withLocalContext({ dir: "./services/api", ignore: ["**/*.test.ts"] })
  .copy("dist", "/app/dist")
  .copy("package.json", "/app/package.json");

const context = await sandbox.uploadTemplateContext({ dir: "./services/api" });
const reused = appSpec.withUploadedContext(context.sha256);
```

Templates use the workspace's default base unless `.fromBaseImage(...)` is set: `new TemplateSpec()` sends no `specVersion` and no base, and the server fills in both. `.fromBaseImage("v2")` asks for base v2; the server picks its image and spec version and decides which bases the workspace may use. Leave `workdir` unset to get the base's default checkout directory for a Git context. With `.fromBaseImage(...)`, leave `specVersion` unset. A child of a template or snapshot takes its parent's spec version.

Build it, observing ordered log/progress events. Build secrets are explicit request-time values: they never land in the template, spec hash, provenance, or logs. Interrupting the observer (handler error, AbortSignal, Ctrl-C) stops watching only; cancelling the remote build is always explicit via `cancelTemplateBuild`.

```typescript
const build = await sandbox.buildTemplate(template, {
  buildSecrets: { GITHUB_TOKEN: token },
  waitForCompletion: true,
  onEvent(event) {
    // Discriminated union, delivered in order; async handlers are awaited sequentially.
    if (event.type === "log") process.stdout.write(event.data);
    else console.log(`[${event.phase}] ${event.state}`, event.step?.label);
  },
});

console.log(build.specHash, build.image?.digestRef); // e.g. acme/node-api@sha256:...
```

A waited build failure throws `TemplateBuildFailedError` carrying the final build. `waitForTemplateBuild(build)` reconnects to an in-flight build with the same ordered, deduplicated event delivery.

Launch sandboxes from the built image. `waitForRuntime: true` also waits for the declared runtime to become READY; runtime failure leaves the sandbox RUNNING and throws `TemplateRuntimeFailedError` carrying the session and redacted failure.

```typescript
const session = await sandbox.create({ image: build.image, waitForRuntime: true });
```

Filesystem snapshots (the default) capture the built filesystem and start the runtime on boot. `snapshotMode: "memory"` (with `runAt: "build"` and a `readyWhen` deadline) captures the running process for near-instant restore; when memory restore is unavailable or incompatible the platform cold-boots the same image rootfs, starts the declared runtime, and waits on the same `readyWhen` contract - never silently falling back to a clean base image.

```typescript
const memorySpec = new TemplateSpec()
  .withGitContext({ repo: "https://github.com/acme/node-api", ref: "main" })
  .run("npm ci")
  .startArgs(["npm", "run", "dev"], {
    runAt: "build",
    snapshotMode: "memory",
    readyWhen: { timeoutSeconds: 60, checks: [{ port: 3000 }] },
  });
```

### Container images

`fromContainerImage(ref, { platform, user, env, credential })` bases a template on a public OCI image such as `ubuntu:24.04` or `python:3.12-slim` (`fromImage` keeps selecting a Luxor image). Only `linux/amd64` is supported. Steps, exec and the start command run as the image's `USER` (or `user`) with its `ENV` and `WORKDIR`; `env` adds variables to that environment, like a Dockerfile `ENV` (`runtimeEnv` reaches only the start command). `startFromImage()` runs its `ENTRYPOINT` and `CMD`. A Git context is optional.

`credential` selects the registry credential for a private image. If you specify one, the build fails when the registry rejects it.
Without an explicit selection, Luxor tries the workspace's only matching credential when resolving the image. If the registry rejects it, Luxor retries anonymously and records a warning.
When several credentials match, Luxor tries an anonymous pull. If the registry denies access, Luxor reports `IMAGE_REGISTRY_CREDENTIAL_AMBIGUOUS`. Check the repository name as well as the credential. Some registries also deny access to missing repositories.
The builder uses the credential selected during resolution. If it is later deleted or rejected, the build fails.

```typescript
import { ContainerImageError, TemplateSpec } from "@luxorai/sandbox";

const spec = new TemplateSpec().fromContainerImage("ubuntu:24.04").run("apt-get update && apt-get install -y curl");
const template = await sandbox.createTemplate({ name: "ubuntu-curl", spec });

try {
  const build = await sandbox.buildTemplate(template, { waitForCompletion: true });
  console.log(build.provenance?.containerImageDigest); // sha256:... the tag resolved to
  const session = await sandbox.create({ image: build.image });
  console.log((await session.run(["cat", "/etc/os-release"])).stdout);
} catch (err) {
  if (err instanceof ContainerImageError) console.error(err.name, err.code); // e.g. ContainerImagePullFailedError IMAGE_NOT_FOUND
  throw err;
}
```

Container image failures extend `TemplateBuildFailedError` and carry the server's `code`: `ContainerImageUnsupportedError` (no shell, not linux/amd64, unsupported manifest or layer), `ContainerImageTooLargeError` (over the image size limit or the template disk) and `ContainerImagePullFailedError` (not found, unauthorized, blocked registry, digest mismatch). `build` is set when the build had started; a registry outage throws the retryable `UnavailableError`.

### Dockerfiles

If the Dockerfile cannot be read, `fromDockerfile` throws `InvalidTemplateSpecError` before the spec is submitted.

`fromDockerfile(pathOrContent, { context, buildArgs, credential })` builds a template from a single-stage Dockerfile, given as a path or as its text. `FROM` becomes the container image base; `RUN`, `COPY`, `ADD` and `WORKDIR` run in order with the `USER`, `ENV` and `SHELL` in effect at their line; `CMD` or `ENTRYPOINT` becomes the start command. When the Dockerfile has `COPY` or `ADD`, `context` (default: the Dockerfile's directory) is uploaded honouring `.dockerignore`. `buildArgs` set `ARG` values and are stored with the template, so pass secrets as `buildSecrets`, which `RUN` sees as environment variables. `credential` names the registry credential to pull a private `FROM` image with, as for `fromContainerImage`. Instructions that cannot be translated (multi-stage builds, `ADD <url>`, `ONBUILD`, `HEALTHCHECK`, `RUN --mount`) are rejected with their line number; `EXPOSE`, `LABEL`, `VOLUME` and `STOPSIGNAL` are ignored with a warning.

JSON preserves the Dockerfile text and any uploaded archive digest. Local paths stay on this machine. After importing a spec that uses `COPY` or `ADD`, use `withLocalContext` to select a directory or `withUploadedContext` to attach an archive if the spec has no digest.

```typescript
const spec = new TemplateSpec().fromDockerfile("./Dockerfile", { buildArgs: { NODE_VERSION: "22" } });
const template = await sandbox.createTemplate({ name: "web", spec });
await sandbox.buildTemplate(template, { buildSecrets: { NPM_TOKEN: token }, waitForCompletion: true });
```

Specs round-trip through strict authored JSON with `JSON.stringify(spec)` / `TemplateSpec.fromJSON(json)`. Enum fields use short lowercase values: checkout `mode` is `"contents"` or `"directory"`; runtime `runAt`, `restartPolicy`, and `snapshotMode` use values such as `"build"`, `"on-failure"`, and `"memory"`. Existing full protobuf enum names remain accepted, unknown fields are rejected, and the canonical spec hash is computed server-side only.

## SSH

Use `session.run()` for normal command execution. `session.ssh()` is a low-level,
bidirectional byte transport for SSH protocol implementations that accept a
custom stream. It does not open a shell or execute command text itself.

A custom SSH integration needs a caller-owned key pair; the private key stays
with your application. Pass the public key in OpenSSH `authorized_keys` format
to Luxor, then authenticate the SSH client with the matching private key and
returned certificate. The minimal SDK sequence is:

```typescript
const credentials = await sandbox.issueSandboxSSHCert(session.id, publicKey);
const transport = await session.ssh();
try {
  // Adapt transport.read(), write(), and close() to your SSH client.
  // Authenticate with the matching private key and credentials.sshCert.
} finally {
  transport.close();
}
```

`credentials.expiresAt` is the absolute certificate expiry.
`credentials.renewalAfterMs` is an optional elapsed-time hint for minting a new
certificate before opening a later connection. `credentials.permissions`
reports the SSH features allowed for the certificate.

For OpenSSH, save `credentials.sshCert` beside the private key as
`<key>-cert.pub`, or pass it with `CertificateFile`. OpenSSH cannot consume
`session.ssh()` directly because the SDK transport is not a TCP socket; it
requires a transport adapter such as a ProxyCommand.

Gateway selection is automatic. Most users should not set `gatewayAddress` or
`LUXOR_SANDBOX_GATEWAY_URL` (or `TENKI_SANDBOX_GATEWAY_URL`); they are advanced overrides for environments with
a custom SSH gateway address. Setting either disables automatic selection.
`sshAuthorizedKeys` installs public keys inside the sandbox, but connections
through Luxor's SSH gateway also require a short-lived certificate from
`issueSandboxSSHCert`.

## Identity

```typescript
const me = await sandbox.whoAmI();
console.log(
  me.ownerId,
  me.workspaces.map((w) => w.id),
);
```

## Usage and limits

```typescript
const usage = await sandbox.getUsage();
const vcpus = usage.find((limit) => limit.key === "max_concurrent_vcpus");
if (vcpus?.max !== undefined) console.log(`${vcpus.current} of ${vcpus.max} vCPUs in use`);
```

Concurrent compute is reported as `max_concurrent_vcpus` (a count) and `max_concurrent_memory` (bytes) when the
Workspace has those limits. `max_concurrent_jobs` is still returned for older clients; prefer the compute entries.

## Default base

The server picks the base of a sandbox or template that names none from the workspace's policy:
`getBaseImageDefaults()` returns what it resolves to, including the guest user and home directory.

```typescript
const defaults = await sandbox.getBaseImageDefaults(); // "" uses the API key's workspace
// defaults.baseImageVersion is "v1" or "v2"; defaults.warnings carries the server's notices
```

A workspace on base v2 still accepts an explicit base v1 request, and a template on a base v1 parent keeps that
base; once base v2 is live they can carry a deprecation warning.

## Error Handling

All SDK errors extend `SandboxError`:

```typescript
import { SandboxError } from "@luxorai/sandbox";

try {
  await session.run(["false"]);
} catch (err) {
  if (err instanceof SandboxError) {
    console.error(err.message);
  }
}
```

## Size Constants

```typescript
import { GB, GiB, KB, KiB, MB, MiB, TB, TiB } from "@luxorai/sandbox";
```

## Workspace secrets

`WorkspaceClient` exposes workspace resources through `workspace.secrets`, independently of sandbox Sessions:

```typescript
import { WorkspaceClient } from "@luxorai/sandbox";

await using workspace = new WorkspaceClient({ workspaceId });
const secret = await workspace.secrets.create("TOKEN", valueBytes, { description: "Deploy token", requestId });
```

Authentication uses `LUXOR_AUTH_TOKEN` or `LUXOR_API_KEY` (`TENKI_AUTH_TOKEN` and `TENKI_API_KEY` are still accepted).
Set `baseUrl` or `LUXOR_CLOUD_API_URL` (or `TENKI_CLOUD_API_URL`) to override the cloud API endpoint independently of sandbox
configuration. Set `workspaceId` once on the client. An omitted or empty workspace ID uses the authenticated workspace key's scope;
other callers must specify one.

`create`, `update`, `get`, `list`, `listVersions`, `revoke`, and `delete` return metadata only.
Values are `Uint8Array`; an empty array creates an empty value. A string third argument to `create`
is the request ID. Update, revoke, and delete require `expectedRevision`. Update changes only what
you set, at least one of `value`, `activeVersion`, `description`, or `availability`: a new value or an
existing `activeVersion` becomes active and restores a revoked secret, while description and
availability changes don't. An empty `description` clears it. Revoking without `version` revokes
every version. Revoking the active version revokes the secret until a new value or an unrevoked
version is made active.

`create("TOKEN", valueBytes, { repository: "acme/api" })` creates a secret that only Luxor CI jobs in
that repository receive, replacing a workspace secret with the same name. The repository must be
connected to the workspace; `listRepositories` pages through the connected repositories and can
filter them with `search`. `update` moves a secret with `availability: "workspace"`, or with
`availability: "repository"` and a `repository`; `list` filters by the same `availability` and `repository`.
`repository` is undefined on workspace secrets. Managed runtimes and secret policies use workspace
secrets only.

Mutations generate a request ID when none is supplied. For retries after an
uncertain result, supply and reuse the same request ID and identical arguments.
The SDK does not retry mutations automatically. `WorkspaceSecretError.code`
preserves the RPC status, including revision conflicts.

Workspace secrets can be referenced by a managed runtime without passing their values:

```typescript
const runtime = new TemplateSpec().start("npm start", {
  secretEnv: { API_TOKEN: "app-token" },
});
const session = await sandbox.create({
  image: "team/base:v1",
  directRuntime: runtime,
  secretOverrides: { "app-token": "development-token" },
});
```

The same `secretEnv` option works with `startArgs` and `processCompose` in stored
templates. Names resolve in the launching workspace. `directRuntime` accepts a
runtime-only `TemplateSpec` and starts at boot; use create options for the image
and resources. Secret targets cannot also appear in ordinary runtime/session env.
`session.hasRuntimeSecrets` and `snapshot.hasRuntimeSecrets` are read-only markers.

`variableEnv` maps targets to workspace variables of the launching workspace the
same way, for example `{ API_BASE_URL: "PROD_API_BASE_URL" }`. Variable values are
not secret, so keep sensitive values in `secretEnv`. A target can come from only
one of the runtime env, the session env, `secretEnv`, and `variableEnv`.

## Workspace variables

`workspace.variables` manages workspace variables: plain-text configuration for Luxor CI jobs
(`${{ vars.NAME }}`) and sandboxes. It shares the client, authentication, and workspace scope with
`workspace.secrets`:

```typescript
const variable = await workspace.variables.create("API_URL", "https://api.acme.dev", {
  repository: "acme/web",
  description: "Staging API",
});
await workspace.variables.update(variable.id, { value: "https://api.acme.com" });
```

`create`, `update`, `get`, `list`, and `delete` return the value, a string of up to 64 KiB that can be
empty or multiline, so keep credentials in secrets. `update`, `get`, and `delete` take the ID that
`create` and `list` return; a name cannot change. `update` changes only what you set, at least one of
`value`, `description`, `availability`, or `repository`; an empty `description` clears it. There are no versions or
request IDs: the last write wins, and a deleted variable cannot be restored. `repository`,
`availability`, and `listRepositories` work as they do for secrets. `WorkspaceVariableError.code`
preserves the RPC status, for example `Code.AlreadyExists` when the name is taken.

## Runtime secret files

Put `secrets://API_TOKEN` in any text file, regardless of filename or extension. Built templates capture unresolved source text from the guest image; direct launches supply content read on the caller. Values resolve from the launching workspace before managed startup.

```typescript
import { readFile } from "node:fs/promises";

// Built template: source is already inside the image.
const spec = new TemplateSpec().start("python3 /app/server.py", {
  secretFiles: [{ source: "/app/env.tpl-sandbox", path: "/app/.env" }],
});

// Direct launch: read on the caller and upload unresolved text.
const session = await client.create({
  image: "my-template:latest",
  secretFiles: [{ path: "/app/.env", content: await readFile("./env.tpl-sandbox", "utf8") }],
  secretOverrides: { API_TOKEN: "STAGING_API_TOKEN" },
});
```

Rendering performs one literal pass, without YAML/JSON/dotenv escaping, environment expansion, or recursive substitution. A backslash before a marker escapes it. Authors must ensure the actual consumer accepts the result; do not shell-source rendered secret text. Use a raw reference for exact-byte credentials, including binary values.

Allowed destinations are under `/home/tenki/`, `/home/sandbox/`, `/workspace/`, or `/app/`. Files are private, owned by tenki, and replaced atomically. Duplicate destinations, unsafe paths, and missing references fail startup. Limits: 64 KiB per secret, 256 KiB per source/output file, 1 MiB total source/output, 32 files, and 64 references across environment and files.

Guest values remain frozen across retries, restart, and ordinary resume; replacement Sessions adopt updates. Escape a file marker as `\secrets://NAME` to preserve `secrets://NAME` for separately authorized outbound injection; the marker grants no authority by itself. See [the file delivery contract](../../../docs/sandbox-secret-files.md) for lifecycle and path details.

## Transparent HTTPS secrets

Create `API_TOKEN` through the workspace Secrets client, then save and select a request policy:

```typescript
await workspaceClient.secrets.policies.create("example", [
  {
    origin: "https://api.example.com",
    methods: ["POST"],
    pathPrefix: "/v1/",
    header: "Authorization",
    secrets: ["API_TOKEN"],
  },
]);
const sandbox = await client.create({ secretPolicies: ["example"] });
```

Use `secretPolicies` in template `start`, `startArgs`, or `processCompose` options for required policies.

Send `Authorization: Bearer secrets://API_TOKEN` from the sandbox. The reference uses the actual secret name. No alias or injection override is required. Rules can instead select a `queryParameter` or `jsonPointer`, with one location per rule and one or more names in `secrets`.

Policies belong to a workspace and apply only to sessions that select them. Template-required names resolve in the launching workspace; explicit selections add to them. Policy edits and deletion affect subsequent requests on attached sessions. Rotation uses the active value, and revoked or deleted secrets are denied. Deleting and recreating a name does not retarget existing bindings.

Every referenced location must match a selected policy before the request is forwarded. Existing egress rules still apply. An unavailable resolver fails closed. Ordinary values and absent fields remain unchanged.

HTTPS interception requires a capable node and guest trust in the managed CA. Permit only trusted origins and paths: an upstream that echoes credentials can expose a value to the guest. See the [workspace secrets guide](../../../docs/src/product/workspace-secrets.md) for location limits and lifecycle behavior.

## Session injection credentials

This feature is gated per workspace (`sandbox-session-credentials`); it defaults to off.
Use credential create explicitly, even with an empty list, to bind session ownership atomically.
Ordinary create and the existing GitHub token option keep their current behavior. There is no
fallback to guest environment variables or to ordinary create if the RPC is unavailable.

Rules specify an origin, methods, path prefix, and destination header. Values are bytes;
returned metadata contains only credential ID, name, revision, and revoked status. Keep the
returned revision for conditional updates: omitted means unconditional, zero means create-only,
and a positive revision means compare-and-set. Revoke accepts the same revision presence.

The guest sends `secrets://NAME` in the configured header. For git, store the **base64-encoded
bytes of `user:token`** and configure the guest header as `Authorization: Basic secrets://GIT`.
The proxy replaces the marker with the pre-encoded value; it does not decode Basic credentials.
The examples below assume `gitCredentialBytes` (Python: `git_credential_bytes`) already contains
that base64 text, obtained outside the guest.

```ts
import { InjectionCredentialInput } from "@tenkicloud/sandbox";

const input = new InjectionCredentialInput("GIT", gitCredentialBytes, [
  {
    origin: "https://github.com",
    methods: ["GET", "POST"],
    pathPrefix: "/your-org/your-repo.git",
    header: "Authorization",
  },
]);
const { session, credentials } = await client.createWithInjectionCredentials([input], { name: "review" });
const updated = await session.setInjectionCredential(input, credentials[0].revision);
await session.revokeInjectionCredential("GIT", updated.revision);
```

Pass `undefined` (or omit the argument), `0`, or a positive integer for the three revision states.
Use the input class to keep values out of JSON and debug inspection. Create accepts the normal
options and uses the normal readiness wait; `WaitReadyFailedError` and `TemplateRuntimeFailedError`
retain the admitted session for cleanup. On credential creates, their optional `credentials` field
contains returned metadata, including revisions after a readiness failure. Template runtime failure
details do not include credential metadata, so that field is empty for those failures.

## GitHub token injection (opt-in)

```typescript
const session = await client.create({ githubToken: token, githubTokenInjection: true });
await session.rotateGitHubToken(replacementToken);
```

The option defaults to false: absent or false preserves the existing raw `GH_TOKEN` and
`GIT_TOKEN` environment behavior. Opting in requires the workspace feature
`sandbox-session-credentials` and nodes supporting HTTPS interception. All of the
session's HTTPS traffic is intercepted, including traffic to unrelated hosts; clients
must trust the guest CA and be compatible with the interceptor. Unsupported servers,
disabled features, or unavailable capable nodes fail creation without falling back to
raw tokens. RPC error status is preserved through the SDK's existing redacted errors.

The guest sees `GH_TOKEN=secrets://SDK_GITHUB_API` and the same `GIT_TOKEN` value.
The SDK stores a raw API credential named `SDK_GITHUB_API` and a pre-encoded Git
credential named `SDK_GITHUB_GIT`. Neither actual value is placed in the guest environment.
`gh` uses the API placeholder; SDK Git helpers and direct `git clone`, `git fetch`,
and `git push` inherit `GIT_CONFIG_*` session environment settings for
`Authorization: Basic secrets://SDK_GITHUB_GIT`, HTTP/1.1, an empty credential helper,
and disabled redirects, scoped to `https://github.com/`. Do not override those settings
or use `gh auth setup-git` / `gh auth login` to replace this configuration. Processes
that discard the session environment must supply the same Git settings themselves.

Only github.com is supported; a non-default `GH_HOST` is rejected. No token is granted
to Enterprise, redirects, LFS storage hosts, or other hosts. Repositories are selected
by Git helpers after creation, so credential rules are host-scoped: API methods
GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS at `https://api.github.com/`, and GET/POST at
`https://github.com/`. The current injection selector only supports path prefixes, so
it cannot restrict an unknown repository to the `info/refs`, `git-upload-pack`, and
`git-receive-pack` suffixes. The Git rule covers those endpoints but also other paths
on that host. Use explicit injection credentials with repository path prefixes if
narrower scope is required.

A nonempty token is required. Caller-supplied `GIT_CONFIG*` environment entries are
rejected to prevent ambiguous authentication. Create-time `cloneRepoUrl` (Go
`WithCloneRepo`, Python `clone_repo_url`) is rejected with this option because older
node-side cloning embeds the token in a URL; call the SDK Git clone helper after
creation instead. The option does not rewrite credentials independently supplied in
other environment variables, URLs, setup scripts, or template secrets.

Rotation is for sessions created with this opt-in. It updates API then Git credentials
using two audited RPCs and does not change the guest environment. The updates are not
atomic: on failure, the first may already have succeeded. Retry the method with the
same replacement token to update both; no automatic retry or environment fallback occurs.
Keep the `SDK_GITHUB_API` and `SDK_GITHUB_GIT` names reserved when combining this option
with explicit injection credentials.

## Managed tailnet DNS

Set `tailnet.acceptDns: true` to resolve short MagicDNS names through the attachment.
This requires a guest with the unchanged Luxor systemd-resolved configuration.
Omitting the option preserves existing DNS behavior; explicit `false` disables managed short-name search.
Managed DNS must be enabled for your workspace.
