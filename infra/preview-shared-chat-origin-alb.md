# Shared preview load balancer for ChatCompletion

Every stage gives the ChatCompletion service its own internet-facing load balancer. A busy
preview tier runs dozens of stages at once, and each load balancer costs a fixed hourly rate
plus a public IPv4 address per availability zone whether or not the preview is used. Previews
can instead share one load balancer and add only a target group and host-based listener rules.

`infra/chatCompletion.ts` does this when `PREVIEW_CHAT_SHARED_LISTENER_ARN` is set on a
preview stage that also uses the shared certificate (`PREVIEW_CHAT_ORIGIN_CERT_ARN`, see
`infra/preview-shared-origin-certificate.md`). A `pr<digits>` stage always qualifies. A tagged
stage (`pr-<tag>-<digits>`) qualifies when `PREVIEW_CHAT_SHARED_TAG_BANDS` gives its tag a band
(see Rule priorities below).

- The Service gets no `loadBalancer`, so SST creates no load balancer, security group,
  listener or target group for it.
- The stage creates its own target group and attaches the ECS service to it.
- It adds two rules to the shared HTTPS listener, both matching the host
  `chat-origin-<SERVER_DOMAIN>`:
  - the stage's CloudFront origin-verify header, for `/api/ai/v1/completions`,
    `/api/embed/chat` and `/api/v1/turns`;
  - `/process` and `/health` from the VPC NAT egress IPs, for the frontend's quest dispatch and
    the status probe.

  With `DISABLE_ORIGIN_VERIFY=true` a single host-only rule replaces both.

- Rule priorities come from the stage name (`sharedPrioritySlot` and `sharedRulePriorities` in
  `infra/previewSharedChatOrigin.ts`), so concurrent deploys never race for one.
- The stage still writes its own alias record for the host, now pointing at the shared load
  balancer, which it looks up from the listener ARN.
- A Service without a load balancer links no URL, so the frontend receives the origin as
  `CHAT_COMPLETION_ORIGIN_URL`, which `chatCompletionBaseUrl()` prefers.
- The stage admits the shared load balancer's security group on port 8080 to its own app
  security group.

The target group and rules are tagged `b4m:preview-stage=<stage>` and removed with the stage.

With the variable unset nothing changes. Production, staging and personal `sst dev` stages
never read it. A tagged preview whose tag has no band keeps its own load balancer.

## Rule priorities

A listener rule priority is unique on the listener, and a deploy that asks for one already in
use fails. A listener has priorities 1 to 50000 and each preview takes two adjacent ones, so
there are 25000 slots, split into ranges that never overlap:

| Stage          | Slot                                 | Priorities                                       |
| -------------- | ------------------------------------ | ------------------------------------------------ |
| `pr<N>`        | `N mod 15000`                        | 1 to 30000                                       |
| `pr-<tag>-<N>` | `15000 + 1000 * band + (N mod 1000)` | 2000 per band, starting at `30001 + 2000 * band` |

A slot's priorities are `2 * slot + 1` and the next integer.

A tagged stage carries another repository's pull request number, so it cannot share the numeric
range: it would land on the `pr<N>` stage with the same number. Each tag instead owns one of
ten bands, named in `PREVIEW_CHAT_SHARED_TAG_BANDS` as comma separated `<tag>:<band>` pairs with
bands 0 to 9, for example `demo:0,other:1`. Two tags can never hold the same band (the deploy
of a tagged stage refuses such a value), so two tags with the same number never collide, and no
tagged stage collides with a numeric one.

Inside one range the slot wraps, as it always has: `pr<N>` and `pr<N + 15000>` share a slot, and
so do `pr-<tag>-<N>` and `pr-<tag>-<N + 1000>`. That only matters if both are alive at once.

Rules for the variable:

- Adding a tag with an unused band is always safe. Until a tag is listed, its previews keep
  their own load balancer.
- Never change the band of a tag that has a live preview, and never hand a band to a new tag
  while a preview of its previous tag is alive. Bands are written out, not taken from the
  position, so removing or reordering entries moves nothing.
- A value that is malformed, or that gives one band to two tags, fails the deploy of tagged
  stages only. `pr<digits>` stages do not read it.

## Ownership

The load balancer, its security group (port 443 from the CloudFront origin-facing prefix list
and the NAT egress IPs) and the HTTPS listener (shared wildcard certificate, fixed 403 default
action) are owned by OpenTofu in the private infrastructure repository. The listener ARN is a
stack output, which the deployer passes as `PREVIEW_CHAT_SHARED_LISTENER_ARN` on preview deploys
only. No stage creates, changes or deletes them.

The private repository also still owns an ingress rule on port 8080 from the load balancer's
security group to the VPC default security group. Stages keep the default group attached beside
their app group (`transitionalDefaultSecurityGroupIds` in `infra/appSecurityGroup.ts`) while
rules managed outside this stack still key on it, so that rule stays in place until the default
group is detached.

## Limits

An Application Load Balancer holds a limited number of listener rules (100 by default,
adjustable) and target groups. Each preview uses two rules and one target group. Raise the
rules quota before the preview fleet approaches half of it.

A teardown that fails after its state is pruned leaves the stage's rules and target group on
the shared listener. They are found by the `b4m:preview-stage` tag and removed by the
deployer's preview sweep.

## Switching an existing preview

A preview that already has its own load balancer moves on its first deploy with the variable
set: SST deletes its load balancer and the alias record is updated in place to point at the
shared one. Chat on that preview can fail for a few minutes during that one deploy. To move a
preview back, unset the variable; its next deploy recreates its own load balancer. A tagged
preview moves the same way on its first deploy after its tag gets a band, and moves back when
the band is removed.
