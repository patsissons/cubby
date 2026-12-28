/// <reference path="../.pb/pb_data/types.d.ts" />
// Platform: resumable uploads (cubby.fs.upload). An `uploads` row is one file
// on its way into a file field of some record; `upload_chunks` holds the
// pieces received so far, one stored file per chunk. Both are written and
// read only by the uploads hook (pb_hooks/uploads.pb.js); clients have no
// access at all and talk to the /_cubby/uploads routes instead. Finishing an
// upload joins the chunks into the target field and deletes them; the row
// itself, finished or not, is swept after a day.
migrate(
  (app) => {
    const usersId = app.findCollectionByNameOrId('users').id
    const hookOnly = { listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null }
    const created = { name: 'created', type: 'autodate', onCreate: true }
    const updated = { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true }

    const uploads = new Collection({
      type: 'base',
      name: 'uploads',
      ...hookOnly,
      fields: [
        { name: 'owner', type: 'relation', required: true, collectionId: usersId, maxSelect: 1, cascadeDelete: true },
        // Where the finished file goes: a record's file field, or (when
        // target_record is empty) the cubby.fs path target_app/target_path.
        { name: 'target_collection', type: 'text', required: true, max: 100 },
        { name: 'target_record', type: 'text', max: 100 },
        { name: 'target_field', type: 'text', required: true, max: 100 },
        { name: 'target_app', type: 'text', max: 100 },
        { name: 'target_path', type: 'text', max: 500 },
        { name: 'name', type: 'text', required: true, max: 200 },
        { name: 'size', type: 'number', onlyInt: true, min: 0 },
        { name: 'chunk_size', type: 'number', onlyInt: true, min: 0 },
        { name: 'chunks', type: 'number', onlyInt: true, min: 0 },
        // The client's hash of the whole file: the same file sent again to
        // the same place picks this upload up instead of starting over.
        { name: 'fingerprint', type: 'text', max: 200 },
        // Set once the file is in place: what the completing request was
        // told, kept so a client that lost that answer can ask again.
        { name: 'result', type: 'json', maxSize: 4000 },
        created,
        updated,
      ],
      indexes: [
        'CREATE INDEX `idx_uploads_owner` ON `uploads` (`owner`)',
        'CREATE INDEX `idx_uploads_created` ON `uploads` (`created`)',
      ],
    })
    app.save(uploads)

    app.save(
      new Collection({
        type: 'base',
        name: 'upload_chunks',
        ...hookOnly,
        fields: [
          { name: 'upload', type: 'relation', required: true, collectionId: uploads.id, maxSelect: 1, cascadeDelete: true },
          // 0-based position in the file (0 is a valid value, so not required)
          { name: 'seq', type: 'number', onlyInt: true, min: 0 },
          // 8 MiB is the largest chunk the routes accept (lib/uploads.js)
          { name: 'data', type: 'file', required: true, maxSelect: 1, maxSize: 8388608, protected: true },
          created,
        ],
        indexes: ['CREATE UNIQUE INDEX `idx_upload_chunks_upload_seq` ON `upload_chunks` (`upload`, `seq`)'],
      })
    )
  },
  (app) => {
    for (const name of ['upload_chunks', 'uploads']) {
      app.delete(app.findCollectionByNameOrId(name))
    }
  }
)
