# Desktop design

Every visible item should help someone choose an action, understand a result or recover from a problem. Ziportal uses neutral surfaces, native type, one primary preview button and small animated marks whose geometry follows check state. It follows the operating system's appearance and reduced-motion preference.

## Decisions

| Reference | Applied in Ziportal |
| --- | --- |
| The [agent observability cards](https://x.com/componest/status/2137098233155379380) and [merge queue](https://x.com/flohoeller/status/2136832567622173094) | Keep the selected details in place as checks change. Place a single checkout graph below the full-width device rows. Label each line and keep the numeric counts legible independently of color. |
| The individual status cards in the [light study](https://x.com/benchodev/status/2129270828831297624/video/1) and [dark study](https://x.com/pitus_/status/2128086519260782612) | A short title, one supporting line and an animated symbol inside a quiet, rounded surface. The same proportions carry through to confirmations, quick controls and feedback. The overview keeps each result directly reachable. |
| Flo Hoeller’s [swimlane study](https://x.com/flohoeller/status/2135661345726947384) and [interactive card](https://www.affectui.com/components/agent-swimlane-card) | An expandable trace connects one coordinator row to actual device attempts, with separate waiting and retry rows. It shows elapsed time and completion counts without estimating how far through a script the worker is. |
| Linear’s [design refresh](https://linear.app/now/behind-the-latest-design-refresh) and [Dispatch](https://dribbble.com/shots/27419854-Dispatch-macOS-SaaS-Dashboard-UI-UX) | Quiet navigation, a restrained accent and compact controls leave space for the result that needs attention. Device setup and rule editing have their own pages. |
| [Buildkite waterfall](https://buildkite.com/docs/pipelines/insights/waterfall), [Inngest traces](https://www.inngest.com/docs/platform-and-operations/traces) and [Tremor tracker](https://npm.tremor.so/docs/visualizations/tracker) | Compare queue time and execution time. Use a thin, selectable strip for recent outcomes. A timeline row or strip sample opens the same underlying job details. |
| Pawel Kontek’s [light](https://layers.to/layers/cmx7j7zb50041s00f61ol8227) and [dark](https://layers.to/layers/cmx9013kc0045o20f9l84zcrm) menu studies, [Raycast](https://www.raycast.com/blog/a-fresh-look-and-feel), [CCMenu](https://ccmenu.org/) and [MenuOps](https://www.menuops.dev/) | Keep project, source, profile, optional destination and launch action together. Show sync, test availability and job issues below them. A paused worker has one resume action. Inline tray feedback leaves the footer usable. |
| Tailscale’s [Mac](https://tailscale.com/blog/windowed-macos-ui-beta) and [Windows](https://tailscale.com/blog/windows-gui-features-1106) clients | Keep everyday actions in the menu bar or tray and put device grants, local paths and large comparisons in a separate manager. |

The application uses original SVG marks, components and motion. The links above credit the visual references. No reference footage or third-party component source is bundled.

## Reading the cards

**Settings → Latest checks** saves a display preference on this computer. **Status line** always shows the four stages, even after a retry. **Hybrid** is the initial setting and also uses the branch and bars below. Neither mode changes how checks run.

- The four dots mean **submitted → queued → running → result**. Queued and running checks always show the line in both modes. The active ring stays on the current stage. A green checkmark or red cross on the fourth dot shows a returned result. A neutral X on that dot means **Retired** after a policy upgrade. A minus means **Cancelled**. A cross on the third dot means the attempts ran out before a result arrived.
- A returning branch marks a successful retry. For a first-attempt pass, the card switches to bars once there are three comparable passes including that run. Comparison requires the same check, platform, worker, requested architecture and toolchain. The bars show up to eight elapsed times, including time in the queue, from oldest to newest. Green marks this run. Hover over a symbol for details.
- **Overview** puts running checks first and reserves room for a recent result and a waiting check. The coordinator looks for the oldest waiting check in the visible history that fits an available worker’s reported capabilities and resources. If every worker is busy, the first eligible check gets the slot. Without worker information the cards use submission order. Capacity and other projects can change which check actually starts next. Opening a card keeps it in place until you close it.
- The tray grid summarizes the latest 30 jobs in the selected project. **Automated tests** shows the number running locally across projects or **Idle**. The Activity strip covers up to 40 recent jobs. Text and icons identify state independently of hue.
- The graph includes every check for the selected plan or standalone snapshot group in the latest 200 jobs. Scroll within the graph for longer plans. Ziportal fetches missing attempt details in groups of eight and reuses unchanged histories.
- A sync summary counts changed and removed paths. Dismissing feedback never marks a verification plan as complete.

## Device connections

![One connected coordinator on the companion](images/paired-devices-dark.png)

Each line starts at **This device**. **Connected to network** means this project has a live Ziportal peer. It does not measure general internet access. Solid links end at online peers, a dashed link with a hollow endpoint means offline, and a broken link with a cross means access has been revoked. A pairing that is offline can reconnect. The sharing address and controls sit below the diagram.

## Review surfaces

![A revision requiring review on this device](images/access-card.png)

When a revision needs permission on this device, **Review project access** appears above Live preview. It opens **Test rules** for inspection. Granting trust remains a separate action.

![Custom snooze picker in a dark tray](images/panel-menu-dark.png)

The picker uses Chromium’s customizable select with native keyboard selection. Deliberate keyboard navigation reveals focus outlines. Clicking, leaving the window and taking a screenshot with a modifier shortcut keep the surrounding controls quiet.

![Compact controls in dark appearance](images/panel-dark.png)

The sidebar uses the Ziportal name and the quick panel leads with the project name. The system icon remains the entry point. Settings groups device controls and preview sources alongside capacity limits, with project removal in a separate row. On a companion, available capacity takes the place of local preview sources.

In each expanded check, the timing panel starts at the status icon. **Job details** toggles a list of selectable identifiers and the attempt count. Each identifier has a copy action. The disclosure works with the keyboard and respects reduced motion.

![Expanded job details and copy actions in dark mode](images/job-details-dark.png)

In Activity use **Cmd/Ctrl+F** to search, **Enter** or **Space** to expand the timeline, and **Left**, **Right**, **Home** or **End** to explore the history strip. **Escape** clears the current inspection or dismisses feedback. The tray also closes on Escape.

Live Activity bars, labels and connectors use one time scale. Initial waits from a single plan line up at zero. Retries keep their individual start times. Events at the same time share a vertical line. Collapsing the timeline or hiding the window stops the frame updates.

In **Snapshots**, the lines draw toward the tips when the comparison first appears or the commits change. A routine status refresh leaves the graph in place. Reduced motion shows the final drawing immediately and disables continuous motion on the timeline.

Run `npm run test:desktop` and `npm run test:pairing` to generate synthetic screenshots in `out/desktop/`. Review the two appearance modes, the 125% zoom case, long project names, empty and disconnected states, the rule comparison, the failure explanation and the confirmation dialog. The desktop suite runs axe-core on its captured management and tray states. OS title bars, native menus, focus behavior, magnification and screen-reader use still need manual checks on each platform.
