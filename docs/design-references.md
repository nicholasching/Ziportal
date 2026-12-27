# Desktop design

Every visible item should help someone choose an action, understand a result or recover from a problem. Ziportal uses neutral surfaces, native type, one primary preview button and small animated marks whose geometry follows check state. It follows the operating system's appearance and reduced-motion preference.

## Decisions

| Reference | Applied in Ziportal |
| --- | --- |
| The individual status cards in the [light study](https://x.com/benchodev/status/2129270828831297624/video/1) and [dark study](https://x.com/pitus_/status/2128086519260782612) | A short title, one supporting line and an animated symbol inside a quiet, rounded surface. The same proportions carry through to confirmations, quick controls and feedback. The overview keeps each result directly reachable. |
| Flo Hoeller’s [swimlane study](https://x.com/flohoeller/status/2135661345726947384) and [interactive card](https://www.affectui.com/components/agent-swimlane-card) | An expandable trace connects one coordinator row to actual device attempts, with separate waiting and retry rows. It shows elapsed time and completion counts without estimating how far through a script the worker is. |
| Linear’s [design refresh](https://linear.app/now/behind-the-latest-design-refresh) and [Dispatch](https://dribbble.com/shots/27419854-Dispatch-macOS-SaaS-Dashboard-UI-UX) | Quiet navigation, a restrained accent and compact controls leave space for the result that needs attention. Device setup and rule editing have their own pages. |
| [Buildkite waterfall](https://buildkite.com/docs/pipelines/insights/waterfall), [Inngest traces](https://www.inngest.com/docs/platform-and-operations/traces) and [Tremor tracker](https://npm.tremor.so/docs/visualizations/tracker) | Compare queue time and execution time. Use a thin, selectable strip for recent outcomes. A timeline row or strip sample opens the same underlying job details. |
| Pawel Kontek’s [light](https://layers.to/layers/cmx7j7zb50041s00f61ol8227) and [dark](https://layers.to/layers/cmx9013kc0045o20f9l84zcrm) menu studies, [Raycast](https://www.raycast.com/blog/a-fresh-look-and-feel), [CCMenu](https://ccmenu.org/) and [MenuOps](https://www.menuops.dev/) | Keep project, source, profile, optional destination and launch action together. Show sync, test availability and job issues below them. A paused worker has one resume action. Inline tray feedback leaves the footer usable. |
| Tailscale’s [Mac](https://tailscale.com/blog/windowed-macos-ui-beta) and [Windows](https://tailscale.com/blog/windows-gui-features-1106) clients | Keep everyday actions in the menu bar or tray and put device grants, local paths and large comparisons in a separate manager. |

The application uses original SVG marks, components and motion. The links above credit the visual references. No reference footage or third-party component source is bundled.

## Reading the cards

- A ring marks a pending or running step. An accepted outcome ends the path with a check or cross. An interrupted attempt never displays a success mark.
- A returning branch on a result marks a successful retry. Once there are three comparable first-pass results, a duration chart can replace the pass mark. Comparison requires the same check, platform, worker, requested architecture and toolchain.
- The tray grid summarizes the latest 30 jobs in the selected project. The Activity strip covers up to 40 recent jobs. Text and icons identify state independently of hue. The trace shows up to eight jobs from one plan or one standalone snapshot group.
- A sync summary counts changed and removed paths. Dismissing feedback never marks a verification plan as complete.

## Review surfaces

![Compact controls in dark appearance](images/panel-dark.png)

The sidebar uses the Ziportal name and the quick panel leads with the project name. The system icon remains the entry point. Settings groups device controls and preview sources alongside capacity limits, with project removal in a separate row. On a companion, available capacity takes the place of local preview sources.

In each expanded check, the timing panel starts at the status icon. **Job details** toggles a list of selectable identifiers and the attempt count. Each identifier has a copy action. The disclosure works with the keyboard and respects reduced motion.

![Expanded job details and copy actions in dark mode](images/job-details-dark.png)

In Activity use **Cmd/Ctrl+F** to search, **Enter** or **Space** to expand the timeline, and **Left**, **Right**, **Home** or **End** to explore the history strip. **Escape** clears the current inspection or dismisses feedback. The tray also closes on Escape.

Run `npm run test:desktop` and `npm run test:pairing` to generate synthetic screenshots in `out/desktop/`. Review the two appearance modes, the 125% zoom case, long project names, empty and disconnected states, the rule comparison, the failure explanation and the confirmation dialog. The desktop suite runs axe-core on its captured management and tray states. OS title bars, native menus, focus behavior, magnification and screen-reader use still need manual checks on each platform.
