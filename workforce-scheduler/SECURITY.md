# Security model

Last full review: December 5, 2026.

## Who can see and change what

Every row belongs to one store. The database enforces this with row-level
security (RLS); the app's screens only hide buttons, they are not the guard.

| Role | Read their store's data | Change schedules, employees, rules, shifts, time off | Invite people |
|---|---|---|---|
| Owner | yes | yes | yes (manager or view-only) |
| Manager | yes | yes | yes (manager or view-only) |
| Viewer | yes | no | no |
| Not signed in | only a published week, through the public schedule link | no | no |

- A person's store and role come from `profiles`. Members can change only
  their own display name there; role and store are set at sign-up or by an
  invite and cannot be edited from the app or the API.
- Policies use `private.current_store_id()` and `private.current_store_role()`.
- The public schedule link calls `get_public_team_schedule(slug, week)`. It
  returns names, positions and shifts for a **published** week only — never
  emails, phone numbers or employee IDs.

## Rules for new work

1. Every new table needs RLS on, a `store_id` (or a parent row with one) and
   policies that compare it with `private.current_store_id()`. Never write a
   policy with `using (true)` for signed-in users: anyone can sign up.
2. Write policies must also check the role is `owner` or `manager`.
3. Server routes act with the **caller's** sign-in token so RLS still applies.
   Do not use the service-role key for anything a user can trigger.
4. The assistant (`app/api/ai-assistant`) only prepares changes; nothing is
   saved until the manager approves, and the save runs with their own
   permissions.
5. After any database change, run the Supabase security advisor and repeat
   the cross-store test: sign in as a user of store B and confirm that
   updates and deletes without a filter touch only store B's rows.

## Known gaps (not yet built)

- No screen to remove a member or change their role. Until there is one,
  remove a person by deleting their row in `profiles` from the Supabase
  dashboard.
- The Squares app shares this Supabase project, so its sign-ups also create
  an empty store here. Move one of the two apps to its own project before a
  public launch.
- `app/api/notify-schedule-route.ts` is not live. Read the notes at the top
  of that file before wiring it up.
