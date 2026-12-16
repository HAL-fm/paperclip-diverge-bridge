# Native Paperclip route — is the HTTP bridge the right long-term shape?

Assessment only; nothing here is built.

## What the docs confirm

Paperclip has two extension routes beyond its built-in adapters.

1. **External adapters / the Adapter Manager.** Adapters are enabled, configured and
   removed through the Adapter Manager, and an external adapter is a package registered
   with the instance. This is the sanctioned way to add a *runtime kind* — so "Diverge"
   could become an `adapterType` of its own, selected from the Harness dropdown, with its
   own configuration UI and its own run transcript rendering, instead of an `http` agent
   with a webhook URL.
2. **Plugins.** Plugins can add views to an agent's page and act as environments
   (`driver: "plugin"`). That is the route for anything that wants to show Diverge state
   *inside* Paperclip, rather than merely run tasks.

A Hermes gateway route also exists (an external-agent invite flow, `openclaw_gateway` and
friends), but it targets agents that can hold a socket and speak a gateway protocol. It is
not a fit for driving a Diverge daemon, whose own client surface is the `diverge` CLI and
the daemon's WebSocket protocol.

## What the docs do not answer

- Whether an external adapter package can declare its own **transcript parser**, or whether
  run output still goes through the plain stdout/stderr capture the `process` adapter uses.
  That decides whether a native adapter could show a Diverge log as a real transcript.
- Whether an external adapter may set **task status policy** (our `in_review`/`blocked`
  convention) as part of the adapter contract, or whether every adapter must report through
  the same issue API the bridge uses today.
- Whether adapter packages may be **vendored per company** (the "vendable pattern" goal), or
  whether installing one is always an instance-level act.

## Recommendation

Stay with the HTTP bridge for now. It costs one small service, needs no Paperclip install
privileges, and it is the only route whose behaviour we have actually verified end to end.
Move to an external adapter when (a) adapter packages are confirmed to be per-company, and
(b) an adapter can own its transcript — otherwise a native adapter buys a dropdown entry and
loses the working report path. The bridge's wire contract (POST in, comment+status out) is
exactly what a native adapter would have to implement anyway, so nothing is thrown away.

One thing to fix regardless: the shared secret currently lives in the agent's
`adapterConfig.headers`, which Paperclip stores in company configuration. It should move to
a Paperclip secret reference (`secret_ref`) so it is encrypted with `secrets/master.key`
and rotatable without editing an agent.
