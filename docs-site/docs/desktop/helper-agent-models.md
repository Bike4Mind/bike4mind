---
title: Helper agent models and budgets
description: Choose the models helper agents use, approve model upgrades, and cap what an Orchestrate run can spend in Bike4Mind Desktop
sidebar_position: 10
last_reviewed: 2026-12-16
tags: [desktop, agents, models, billing]
---

# Helper agent models and budgets

Orchestrate lets an agent start helper agents for parts of a task. This page explains which model each helper uses, how a helper can ask for a stronger one, and how a run's spending is limited.

Orchestrate is off until you turn it on in the composer. Nothing on this page changes how a normal Chat or Code conversation works.

## How helpers get their model

The planner is the model you pick in the conversation's model picker. Helpers work in one of three roles: implementation, exploration and review.

Open **Settings > Agents and code > Models for helper agents** to set a model for each role. Every role selector offers **Inherit parent model** and your model list. A model that cannot be used for a helper is marked **(unavailable)** and cannot be chosen.

- A role you leave on **Inherit parent model** uses the model of the agent that started the helper. The parent keeps its own model.
- A role you set to a specific model uses that model for every helper in the role.
- **Permitted spawn overrides** lists the models an agent may request for a single helper instead of the role default. A family name such as sonnet starts the newest model allowed here. With none allowed, agents are not offered a model choice. **Allow the newest Opus, Sonnet and Haiku** fills the list for you.

Select **Save future-run defaults** to keep your choices. They apply when you next turn Orchestrate on. Turning Orchestrate on takes a snapshot of them for that run, so changing the settings, or turning Orchestrate off, does not change helpers that have already started.

## The cheaper-worker preset

The preset is experimental and opt-in. It never applies on its own.

**Use current Sonnet workers, inherited review** fills in the role selectors. It also clears **Permitted spawn overrides** and the upgrade models and roles, so set them again before you save:

- Implementation and exploration use the newest available Sonnet model that supports tools.
- Review stays on **Inherit parent model**.

The preset does not choose the planner. Pick an Opus model in the conversation's model picker yourself. The button is unavailable when your model list has no suitable Sonnet model. You can change any role after you apply the preset, and nothing is saved until you select **Save future-run defaults**.

A cheaper model costs less per request, but a helper may need more attempts to finish, so the preset does not promise a lower total cost. Use a run budget to bound what a run can spend.

## Asking for a stronger model

A helper that cannot finish its task can ask for a stronger model. You decide whether it gets one:

- Under **Models available for an approved task upgrade**, choose the models a helper may be upgraded to. In the roles selector under the same heading, choose which roles may be upgraded. A request outside these lists cannot be approved.
- Desktop always asks first. Automatic upgrades are not available.
- A model cannot approve an upgrade. Only you can, from the helper's agent details.

When a helper asks, its details show the model it requested, the attempts so far (the model and why each one started), and the evidence it gathered. Choose a model in **Task upgrade model**, then select **Approve this model upgrade** or **Deny upgrade**. You can approve once the helper's current attempt has stopped.

- **Approve** starts one new attempt on the same task, in the same conversation, with its existing changes and history.
- **Deny** leaves the helper blocked and starts no new attempt.

An approval affects only that helper. The planner and the other helpers keep their models. The upgraded attempt counts against the run budget like any other request in the run.

## Run budgets

A run budget limits the credits one Orchestrate run can spend.

### Set a budget

When you turn Orchestrate on, **Start orchestrating** asks for a **Credit budget for this run**. Enter a whole number of credits, or leave it blank to start without a budget. The composer then shows "Budget: N credits".

The planner and every helper share one budget. It counts every request charged to the run:

- Turns, including the turns that wake a parent when a helper finishes, and helper attempts that retry or restart a task.
- Exploration and review.
- Titles, summaries and suggestions.
- Approval checks.
- Paid tools: image, video, music, speech and sound generation.

A run with no budget has no run-level limit. Your account balance and any organization limits still apply to every run.

### When the budget runs low or out

The run shows a notice once per budget when it has committed 80% of that budget. When the budget runs out, the run pauses:

- The thread shows "Paused - run budget used". New turns from every agent in the run are refused without being sent, and the work so far is kept. A request already running finishes, and the server refuses any round that no longer fits.
- Enter a higher number in **New budget** and select **Raise and resume**. The run continues with the sessions the budget had stopped.
- A budget can only be raised. Buying credits does not raise it.
- A run that started without a budget cannot be given one. Turn Orchestrate off and on, and enter a budget when you start the new run.

### What the budget guarantees

The budget is a strong limit, not an exact one.

- Before a request runs, it claims up to the most its next round can cost from the budget. Requests running at the same time cannot together be admitted past it, and a claim goes back to the run when its request finishes, fails or is abandoned.
- Claims are priced from an estimate of the input. A request that costs more than it claimed is still charged what it cost, so a run can end up over its budget by at most that estimate miss for each request in flight when it stops.
- A run can pause while credits remain, when the next request's claim does not fit in what is left. When Desktop can read the run's usage, the pause message shows what has been spent, what is reserved and what is left.
- The budget bounds credits charged. It does not replace your account balance or an organization's member limits, which apply on their own.

## Next steps

- [Chat and Code](./chat-and-code.md) - turn on Orchestrate and find the Agents place.
- [Billing](./billing.md) - your credit balance, plans and credit packs.
