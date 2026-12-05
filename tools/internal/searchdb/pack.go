package searchdb

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	DefaultPackFileName = "formal-papers-treedb.tar.gz"
	DefaultMaxPackMB    = 95
	MaxIndexDBBytes     = 64 << 20 // 64 MiB hard ceiling for browser Wasm heap
	maxUnpackedTotal    = 512 << 20
)

// PackDir archives a closed TreeDB workDir into outDir/formal-papers-treedb.tar.gz,
// writes manifest.json and SHA256SUMS, and enforces pack and index.db ceilings.
func PackDir(workDir, outDir string, manifest *Manifest, maxPackMB int) (*Manifest, error) {
	if maxPackMB <= 0 {
		maxPackMB = DefaultMaxPackMB
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return nil, fmt.Errorf("create out dir: %w", err)
	}

	type packEntry struct {
		absPath string
		relPath string
		size    int64
	}
	var entries []packEntry
	var indexDBBytes int64

	err := filepath.WalkDir(workDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		base := d.Name()
		if base == "LOCK" || strings.HasSuffix(base, ".lock") || strings.HasSuffix(base, ".tmp") {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		// Skip empty/zero-byte transient files.
		if info.Size() == 0 {
			return nil
		}
		rel, err := filepath.Rel(workDir, path)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		if base == "index.db" {
			indexDBBytes += info.Size()
		}
		entries = append(entries, packEntry{
			absPath: path,
			relPath: relSlash,
			size:    info.Size(),
		})
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("walk work dir: %w", err)
	}
	if len(entries) == 0 {
		return nil, errors.New("no files found to pack in work dir")
	}
	if indexDBBytes > MaxIndexDBBytes {
		return nil, fmt.Errorf("index.db size %d bytes exceeds 64 MiB ceiling (%d bytes)", indexDBBytes, MaxIndexDBBytes)
	}

	sort.Slice(entries, func(i, j int) bool { return entries[i].relPath < entries[j].relPath })

	packPath := filepath.Join(outDir, DefaultPackFileName)
	f, err := os.Create(packPath)
	if err != nil {
		return nil, fmt.Errorf("create pack file: %w", err)
	}
	hasher := sha256.New()
	mw := io.MultiWriter(f, hasher)
	gz, err := gzip.NewWriterLevel(mw, gzip.BestCompression)
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	tw := tar.NewWriter(gz)

	for _, e := range entries {
		hdr := &tar.Header{
			Name:     e.relPath,
			Mode:     0o644,
			Size:     e.size,
			Typeflag: tar.TypeReg,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			_ = tw.Close()
			_ = gz.Close()
			_ = f.Close()
			return nil, fmt.Errorf("write tar header %s: %w", e.relPath, err)
		}
		src, err := os.Open(e.absPath)
		if err != nil {
			_ = tw.Close()
			_ = gz.Close()
			_ = f.Close()
			return nil, fmt.Errorf("open %s: %w", e.relPath, err)
		}
		if _, err := io.Copy(tw, src); err != nil {
			_ = src.Close()
			_ = tw.Close()
			_ = gz.Close()
			_ = f.Close()
			return nil, fmt.Errorf("copy %s: %w", e.relPath, err)
		}
		_ = src.Close()
	}

	if err := tw.Close(); err != nil {
		_ = gz.Close()
		_ = f.Close()
		return nil, fmt.Errorf("close tar: %w", err)
	}
	if err := gz.Close(); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("close gzip: %w", err)
	}
	if err := f.Close(); err != nil {
		return nil, fmt.Errorf("close pack file: %w", err)
	}

	st, err := os.Stat(packPath)
	if err != nil {
		return nil, err
	}
	maxPackBytes := int64(maxPackMB) << 20
	if st.Size() > maxPackBytes {
		_ = os.Remove(packPath)
		return nil, fmt.Errorf("pack size %d bytes exceeds --max-pack-mb=%d (%d bytes)", st.Size(), maxPackMB, maxPackBytes)
	}

	packSHA := hex.EncodeToString(hasher.Sum(nil))
	outManifest := *manifest
	outManifest.PackFile = DefaultPackFileName
	outManifest.PackBytes = st.Size()
	outManifest.PackSHA256 = packSHA
	outManifest.IndexDBBytes = indexDBBytes

	manifestJSON, err := json.MarshalIndent(&outManifest, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("marshal manifest.json: %w", err)
	}
	manifestJSON = append(manifestJSON, '\n')
	manifestPath := filepath.Join(outDir, "manifest.json")
	if err := os.WriteFile(manifestPath, manifestJSON, 0o644); err != nil {
		return nil, fmt.Errorf("write manifest.json: %w", err)
	}

	mSum := sha256.Sum256(manifestJSON)
	sumsContent := fmt.Sprintf("%s  %s\n%s  manifest.json\n", packSHA, DefaultPackFileName, hex.EncodeToString(mSum[:]))
	if err := os.WriteFile(filepath.Join(outDir, "SHA256SUMS"), []byte(sumsContent), 0o644); err != nil {
		return nil, fmt.Errorf("write SHA256SUMS: %w", err)
	}

	return &outManifest, nil
}

// UnpackTarGz extracts packPath into destDir, failing closed on path traversal,
// symlinks/special files, corrupt gzip/tar streams, or exceeded pack-size budgets.
func UnpackTarGz(packPath, destDir string, maxPackMB int) error {
	st, err := os.Stat(packPath)
	if err != nil {
		return err
	}
	if maxPackMB > 0 && st.Size() > int64(maxPackMB)<<20 {
		return fmt.Errorf("pack size %d bytes exceeds max %d MiB", st.Size(), maxPackMB)
	}
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return err
	}
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}

	f, err := os.Open(packPath)
	if err != nil {
		return err
	}
	defer f.Close()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("invalid gzip archive: %w", err)
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	var totalWritten int64
	var indexDBBytes int64
	fileCount := 0

	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("corrupt tar archive: %w", err)
		}
		name := hdr.Name
		if name == "" || strings.HasPrefix(name, "/") || strings.HasPrefix(name, "\\") {
			return fmt.Errorf("illegal absolute tar path: %q", name)
		}
		clean := filepath.Clean(filepath.FromSlash(name))
		if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(os.PathSeparator)) || filepath.IsAbs(clean) {
			return fmt.Errorf("path traversal rejected: %q", name)
		}
		target := filepath.Join(absDest, clean)
		relCheck, err := filepath.Rel(absDest, target)
		if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(os.PathSeparator)) {
			return fmt.Errorf("path escapes destination: %q", name)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size < 0 {
				return fmt.Errorf("negative file size for %q", name)
			}
			totalWritten += hdr.Size
			if totalWritten > maxUnpackedTotal {
				return fmt.Errorf("unpacked archive exceeds safety limit (%d bytes)", maxUnpackedTotal)
			}
			if filepath.Base(clean) == "index.db" {
				indexDBBytes += hdr.Size
				if indexDBBytes > MaxIndexDBBytes {
					return fmt.Errorf("unpacked index.db %d bytes exceeds 64 MiB ceiling", indexDBBytes)
				}
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
			if err != nil {
				return err
			}
			n, copyErr := io.Copy(out, io.LimitReader(tr, hdr.Size+1))
			closeErr := out.Close()
			if copyErr != nil {
				return fmt.Errorf("extract %q: %w", name, copyErr)
			}
			if closeErr != nil {
				return fmt.Errorf("close %q: %w", name, closeErr)
			}
			if n != hdr.Size {
				return fmt.Errorf("size mismatch extracting %q: wrote %d, header %d", name, n, hdr.Size)
			}
			fileCount++
		default:
			return fmt.Errorf("unsupported tar entry type %d for %q", hdr.Typeflag, name)
		}
	}
	if fileCount == 0 {
		return errors.New("tar archive contained no regular files")
	}
	return nil
}
