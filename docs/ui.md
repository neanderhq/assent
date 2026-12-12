# Assent UI

Assent uses the Neander shadcn foundation 1.0.0 and the Attio data workspace framework 2.0.0 reference pilot. Both came from Neander backend commit `ecbc9a66e92f53e465482161ff3635ad2ced45b2`. [Foundation metadata](../.neander/foundation.json) records the Assent accent and the generated contrast adjustment for dark mode.

The data workspace pattern fits collections of purchase records, requester and reviewer queues, and a detailed record with revision history. Assent uses its own labels, fields and workspace policy. Linear’s issue workflow, Notion’s document canvas and the Scheduling framework target different daily work.

- Keep the Attio shell, collection filters, navigation and record drawer on request collections.
- Use the pack’s page and layout components for request creation, review, finance summary and workspace settings. Use source-owned shadcn controls where the pack has no matching component.
- Use foundation components and the Assent mark for sign-in, account actions, workspace creation and invitation acceptance.
- Keep review status legible without color. Use labeled controls, predictable keyboard focus and visible validation. Check long text and narrow mobile widths across account setup, purchase intake, decision, sample finance actions and export.
- Exercise role access and state transitions through the built app. Use only reviewed fictional Assent captures in the template gallery.

[Framework source](../src/neander-design-pack/attio/2.0.0/AttioFramework.tsx)  
[Foundation primitives](../components/ui/)

Assent’s workspace boundary supplies focus entry, focus containment, Escape dismissal and focus return for the pinned pack’s responsive rail and record drawer. App-owned mobile styles expand the affected touch targets while preserving the pack’s collection layout.

## Theme

Assent keeps its recorded Attio framework. The app-owned shared tokens in `app/globals.css` follow the Neander template family spec: stock shadcn/ui neutral colours (black `#171717` primary, `#f5f5f5` secondary), Inter at 14px/20px from `@fontsource/inter` and a 0.625rem radius. Page titles are 24/32, section titles 16/24, cards 14px radius with 24px padding, dialogs 16px radius, and the workspace header and brand row are 56px with a 28px mark. There is no brand color: the foundation's `brand-accent` and `primary-hover` tokens point at stock values, and `success` and `warning` point at the neutral secondary surface. Request status is text in a stock Badge, with `destructive` kept for rejected requests. The pinned pack's files stay unchanged. App-owned rules in `app/globals.css` raise its smallest labels to 12px and extend phone touch targets.
