# Import two catalogue records

Use a copy of this folder and a CLI build with `--create-missing` in
`superbee source snapshot bind --help`. From the copy, inspect
[the mapping](bundle/feeds/catalogue.md) and [first.json](first.json).
The empty bundle already has the Item and Signal conventions.

1. Preview the binding. Leave out `--create-missing` to see the linked-only default.
   Repeat the command you chose with `--accept <digest>` using its printed digest.

   ```sh
   superbee source snapshot bind feeds/catalogue --dir bundle --create-missing
   ```

2. Preview the input. With creation enabled expect two candidates. Repeat with
   `--accept <digest>` using this new preview's digest, then list the two documents.

   ```sh
   superbee source snapshot run feeds/catalogue --dir bundle --snapshot first.json
   superbee list --dir bundle --type Item
   ```

3. Append a note below the frontmatter in the Camera file in `bundle/items/`.
   Preview and accept the run with `second.json`. Camera is now on loan and the note
   remains. Preview and accept the same file again. No new documents appear.

4. Change Camera's availability by hand to `reserved`. Copy first.json to third.json
   and set its generation to 3. Preview and accept third.json. The local value stays.
   Inspect the conflict with `superbee list --dir bundle --type Signal`.

For your own data, use a fresh copy and replace the Item convention, mapping and records.
Keep the external key stable across renames. Use a separate source document for a different
mapping. The producer supplies JSON only. Keep credentials and downloads outside the bundle.

## Growing a collection

Each input can contain up to 10,000 records and 2 MiB, with at most 100 new targets
per run. Send successive partial snapshots with increasing generations. These limits apply
to each input. The preview reports a separate byte estimate for the entire collection,
including the space needed to recover interrupted writes.

A local snapshot binding reserves up to 128 MiB for recovery. A feed bound with the
older 4 MiB budget keeps that budget until you repeat step 1 with the same options
and accept its new digest. Finish interrupted creation first. The change preserves
accepted values and the last generation. Keep the whole private state directory
together when backing up or restoring a feed.
