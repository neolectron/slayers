# @slayers/policy

The vocabulary of authorization in an Effect application: who acts, what decides whether they
may, and what must not run without that decision.

Used across the [documentation](../../docs/policy/README.md).

## Who acts

**Actor**:
Whoever a unit of work runs as: a user, an agent acting for one, the system.
_Avoid_: user, principal, subject, caller

**Current actor**:
The actor the running unit of work acts as.
_Avoid_: session, context user

**Role**:
A named capability an actor holds, granted outside the library and loaded on demand.
_Avoid_: permission, group, scope

**Roles cache**:
The place, chosen by the application, that remembers an actor's roles so they are not loaded again.
_Avoid_: role memo, role store

## Deciding

**Policy**:
A named rule that allows or denies the current actor something.
_Avoid_: rule, guard, check, permission

**Decision**:
What a policy concluded: allow, deny, or error when it could not conclude.
_Avoid_: result, outcome, verdict

**Denial**:
A decision that the current actor may not do what it asked.
_Avoid_: rejection, refusal, 403

**Alternative**:
A policy tried only when the one before it denied, the pair counting as one decision.
_Avoid_: fallback, or-policy

**Negation**:
A policy that allows exactly what another policy denies.
_Avoid_: inverse, not-policy

**Masked denial**:
A denial answered as another failure, such as not found, so it reveals nothing.
_Avoid_: hidden 403, deny-as

## Guarding

**Unit of work**:
One request, tool call or job, run as one actor.
_Avoid_: operation, handler, call

**Guarded method**:
A method that declares it only runs under a policy, so calling it without one does not compile.
_Avoid_: protected service, secured method

**Policy requirement**:
The mark a guarded method carries, which only running a policy around it satisfies.
_Avoid_: permit, token, grant, capability

**Gate**:
The middleware that authenticates each request of an API and runs the policy its endpoint declares before its handler.
_Avoid_: enforcer, guard middleware, auth middleware

**Route policy**:
The policy an endpoint declares for its gate, checked before anything the handler loads.
_Avoid_: endpoint guard, route rule

**Public endpoint**:
An endpoint anyone may call, outside any gate, with its stated reason.
_Avoid_: open route, anonymous endpoint, exemption

**Coverage**:
The list of endpoints that declare no route policy, or one their gate never runs.
_Avoid_: audit report, guard map
