# @slayers/policy

The vocabulary of authorization in an Effect application: who acts, what decides whether they
may, and how the answer is guaranteed before it leaves.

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
The place that remembers an actor's roles so they are not loaded again, chosen by the application.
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

**Top-level decision**:
A decision made directly by a unit of work, not inside another policy, alternative or negation.
_Avoid_: outer decision, root decision

## Guaranteeing

**Unit of work**:
One request, tool call or job, which must be allowed before its answer leaves.
_Avoid_: operation, handler, call

**Transport**:
What receives units of work from outside and answers them, such as an HTTP server or a tool dispatcher.
_Avoid_: adapter, entrypoint, server

**Authorization**:
The obligation, carried by every policy, that what it decides is enforced.
_Avoid_: auth, authz marker, enforcement flag

**Enforcement**:
The guarantee that a unit of work answers only once a top-level decision allowed it.
_Avoid_: policy check, guarding

**Ledger**:
The record of every decision made while a unit of work runs.
_Avoid_: log, trail, audit log

**Fail closed**:
Treating a unit of work that no policy allowed as refused, never as answered.
_Avoid_: strict mode, deny by default

**Unauthorized work**:
A unit of work that succeeded although no top-level decision allowed it.
_Avoid_: leak, unchecked request

**Exemption**:
A whole unit of work deliberately run without enforcement, with its stated reason.
_Avoid_: bypass, skip, whitelist

**Public endpoint**:
An HTTP endpoint exempt from enforcement because anyone may call it.
_Avoid_: open route, anonymous endpoint

**Coverage**:
The list of endpoints that enforcement guards, does not guard, or exempts as public.
_Avoid_: audit report, guard map

**Unguarded endpoint**:
An endpoint that enforcement does not apply to, by omission rather than exemption.
_Avoid_: unprotected route, public endpoint

## Protecting data

**Protected service**:
A service that answers only to work a policy has allowed.
_Avoid_: secured service, guarded repository

**Permit**:
The proof, held by work a policy allowed, that a protected service requires.
_Avoid_: token, grant, capability, ticket
