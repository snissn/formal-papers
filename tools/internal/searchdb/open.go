package searchdb

import (
	"os"
	"path/filepath"

	treedb "github.com/snissn/gomap/TreeDB"
	backenddb "github.com/snissn/gomap/TreeDB/db"
)

// OpenForBuild opens a writable TreeDB configured for compact packing:
// WAL-off relaxed profile with ValueLog.PointerThreshold=64 so index.db stays
// tiny in browser Wasm heap while values are compressed in value_vlog/.
func OpenForBuild(dir string) (*treedb.DB, error) {
	opts := treedb.OptionsFor(treedb.ProfileNoWALFast, dir)
	opts.ValueLog.PointerThreshold = 64
	return treedb.Open(opts)
}

// RebindExtractedSnapshot rewrites durable-root physical file identities in an
// extracted TreeDB snapshot directory so OpenReadOnly accepts relocated files
// (both on native filesystems and in browser OPFS).
func RebindExtractedSnapshot(dir string) error {
	mainDir := filepath.Join(dir, "maindb")
	if _, err := os.Stat(filepath.Join(mainDir, "index.db")); err == nil {
		return backenddb.RebindDurableRootSnapshotLayoutV1(mainDir, dir)
	}
	if _, err := os.Stat(filepath.Join(dir, "index.db")); err == nil {
		return backenddb.RebindDurableRootSnapshotV1(dir)
	}
	return nil
}

// OpenReadOnly opens a compacted TreeDB database in read-only mode (both native
// and GOOS=js GOARCH=wasm). If the snapshot was freshly extracted to a new
// directory/OPFS mount, it automatically rebinds durable-root file identities
// and retries once.
func OpenReadOnly(dir string) (*treedb.DB, error) {
	db, err := treedb.Open(treedb.Options{
		Dir:      dir,
		ReadOnly: true,
	})
	if err == nil {
		return db, nil
	}
	if rebindErr := RebindExtractedSnapshot(dir); rebindErr != nil {
		return nil, err
	}
	return treedb.Open(treedb.Options{
		Dir:      dir,
		ReadOnly: true,
	})
}
