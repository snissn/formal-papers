package searchdb

import (
	"context"
	"os"
	"path/filepath"

	treedb "github.com/snissn/gomap/TreeDB"
	backenddb "github.com/snissn/gomap/TreeDB/db"
)

const buildValueLogMaxSegmentBytes int64 = 32 << 20 // 32 MiB

// OpenForBuild opens a writable TreeDB configured for compact packing:
// WAL-off relaxed profile with ValueLog.PointerThreshold=64 so index.db stays
// tiny in browser Wasm heap while values are compressed in <= 32 MiB segments
// under value_vlog/ and leaf_vlog/.
func OpenForBuild(dir string) (*treedb.DB, error) {
	opts := treedb.OptionsFor(treedb.ProfileNoWALFast, dir)
	opts.ValueLog.PointerThreshold = 64
	opts.ValueLog.Generational.Policy = treedb.ValueLogGenerationHotWarmCold
	opts.ValueLog.Generational.HotSegmentTargetBytes = buildValueLogMaxSegmentBytes
	opts.ValueLog.Generational.WarmSegmentTargetBytes = buildValueLogMaxSegmentBytes
	opts.ValueLog.Generational.ColdSegmentTargetBytes = buildValueLogMaxSegmentBytes
	opts.ValueLog.Generational.LeafSegmentTargetBytes = buildValueLogMaxSegmentBytes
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

// RebindExtractedSnapshotWithRemote rewrites durable-root physical file
// identities for local files while leaving remote value-log and leaf-log
// segment entries untouched so OpenReadOnlyRemote can supply them via
// Options.ValueLog.RemoteSegments.
func RebindExtractedSnapshotWithRemote(dir string, remotePaths map[string]struct{}) error {
	mainDir := filepath.Join(dir, "maindb")
	if _, err := os.Stat(filepath.Join(mainDir, "index.db")); err == nil {
		return backenddb.RebindDurableRootSnapshotLayoutWithRemotePathsV1(context.Background(), mainDir, dir, remotePaths)
	}
	if _, err := os.Stat(filepath.Join(dir, "index.db")); err == nil {
		return backenddb.RebindDurableRootSnapshotLayoutWithRemotePathsV1(context.Background(), dir, "", remotePaths)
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

// OpenReadOnlyRemote opens a compacted TreeDB database in read-only mode using
// local index metadata and remote io.ReaderAt-backed value-log / leaf-log
// segments. If the snapshot was freshly extracted to a new directory/OPFS
// mount, it automatically rebinds local durable-root file identities while
// preserving remote segment entries and retries once.
func OpenReadOnlyRemote(dir string, remoteSegs []treedb.RemoteValueLogSegment) (*treedb.DB, error) {
	remotePaths := make(map[string]struct{}, len(remoteSegs))
	for _, seg := range remoteSegs {
		if seg.Path != "" {
			remotePaths[filepath.ToSlash(filepath.Clean(seg.Path))] = struct{}{}
		}
	}
	opts := treedb.Options{
		Dir:      dir,
		ReadOnly: true,
		ValueLog: treedb.ValueLogOptions{
			RemoteSegments: remoteSegs,
		},
	}
	db, err := treedb.Open(opts)
	if err == nil {
		return db, nil
	}
	if rebindErr := RebindExtractedSnapshotWithRemote(dir, remotePaths); rebindErr != nil {
		return nil, err
	}
	return treedb.Open(opts)
}

// OpenEngineReadOnlyRemote opens dir in read-only remote-segment mode and
// initializes an Engine.
func OpenEngineReadOnlyRemote(dir string, remoteSegs []treedb.RemoteValueLogSegment) (*Engine, error) {
	db, err := OpenReadOnlyRemote(dir, remoteSegs)
	if err != nil {
		return nil, err
	}
	eng, err := NewEngine(db)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	return eng, nil
}
