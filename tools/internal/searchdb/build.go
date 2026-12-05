package searchdb

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/snissn/formal-papers/tools/internal/leanparse"
	treedb "github.com/snissn/gomap/TreeDB"
)

// BuildOptions controls TreeDB index construction from a formal-papers checkout.
type BuildOptions struct {
	RepoDir         string
	WorkDir         string
	CommitSHA       string
	Workers         int
	MaxDeclsPerFile int
}

type parsedFileResult struct {
	relPath string
	decls   []leanparse.Decl
	err     error
}

// selectFileDecls keeps all landmark type/megatheorem declarations (structure,
// class, inductive, abbrev, megatheorem, axiom) and fills up to maxPerFile
// prioritizing explicitly annotated decls, defs, and documented theorems/lemmas
// in source order.
func selectFileDecls(decls []leanparse.Decl, maxPerFile int) []leanparse.Decl {
	if maxPerFile <= 0 || len(decls) <= maxPerFile {
		return decls
	}
	keep := make([]bool, len(decls))
	kept := 0
	for i, d := range decls {
		switch d.Kind {
		case "structure", "class", "inductive", "abbrev", "megatheorem", "axiom":
			keep[i] = true
			kept++
		default:
			if d.Mega {
				keep[i] = true
				kept++
			}
		}
	}
	fillPass := func(match func(leanparse.Decl) bool) {
		for i, d := range decls {
			if kept >= maxPerFile {
				return
			}
			if keep[i] || !match(d) {
				continue
			}
			keep[i] = true
			kept++
		}
	}
	fillPass(func(d leanparse.Decl) bool { return len(d.Refs) > 0 && d.Kind == "def" })
	fillPass(func(d leanparse.Decl) bool { return len(d.Refs) > 0 })
	fillPass(func(d leanparse.Decl) bool { return d.Kind == "def" && d.Doc != "" })
	fillPass(func(d leanparse.Decl) bool { return d.Kind == "def" })
	fillPass(func(d leanparse.Decl) bool { return (d.Kind == "theorem" || d.Kind == "lemma") && d.Doc != "" })
	fillPass(func(d leanparse.Decl) bool { return true })

	out := make([]leanparse.Decl, 0, kept)
	for i, d := range decls {
		if keep[i] {
			out = append(out, d)
		}
	}
	return out
}

// BuildIndex parses all PaperLib/**/*.lean files under opts.RepoDir, loads
// canonical taxonomy and bibliographic annotations, writes a compacted TreeDB
// database into opts.WorkDir, and returns the resulting Manifest.
func BuildIndex(opts BuildOptions) (*Manifest, error) {
	if opts.RepoDir == "" || opts.WorkDir == "" {
		return nil, fmt.Errorf("RepoDir and WorkDir are required")
	}
	if err := os.MkdirAll(opts.WorkDir, 0o755); err != nil {
		return nil, fmt.Errorf("create work dir: %w", err)
	}

	tax, err := leanparse.LoadTaxonomy(opts.RepoDir)
	if err != nil {
		return nil, fmt.Errorf("load taxonomy: %w", err)
	}
	ann, err := leanparse.LoadAnnotations(opts.RepoDir)
	if err != nil {
		return nil, fmt.Errorf("load annotations: %w", err)
	}

	paperLibRoot := filepath.Join(opts.RepoDir, "PaperLib")
	var relFiles []string
	err = filepath.WalkDir(paperLibRoot, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			if strings.HasPrefix(d.Name(), ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(d.Name(), ".lean") {
			return nil
		}
		rel, err := filepath.Rel(opts.RepoDir, path)
		if err != nil {
			return err
		}
		relFiles = append(relFiles, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("walk PaperLib: %w", err)
	}
	sort.Strings(relFiles)

	workers := opts.Workers
	if workers <= 0 {
		workers = runtime.NumCPU()
		if workers < 1 {
			workers = 1
		}
	}

	db, err := OpenForBuild(opts.WorkDir)
	if err != nil {
		return nil, fmt.Errorf("open treedb for build: %w", err)
	}
	closed := false
	defer func() {
		if !closed {
			_ = db.Close()
		}
	}()

	tokPostings := make(map[string][]uint32, 16384)
	areaPostings := make(map[string][]uint32, 64)
	kindPostings := make(map[string][]uint32, 16)
	modPostings := make(map[string][]uint32, len(relFiles))
	var megaPostings []uint32
	var carrierPostings []uint32

	const batchSize = 2048
	batch := db.NewBatch()
	inBatch := 0
	flushBatch := func() error {
		if inBatch == 0 {
			return nil
		}
		if err := batch.Write(); err != nil {
			return err
		}
		if err := batch.Close(); err != nil {
			return err
		}
		batch = db.NewBatch()
		inBatch = 0
		return nil
	}

	var nextID uint32
	annotatedCount := 0
	modRefsWritten := make(map[string]struct{}, len(relFiles))
	curBlock := make([]DeclRecord, 0, DeclBlockSize)
	var curBlockID uint32

	flushDeclBlock := func() error {
		if len(curBlock) == 0 {
			return nil
		}
		encoded, err := json.Marshal(curBlock)
		if err != nil {
			return fmt.Errorf("marshal decl block %d: %w", curBlockID, err)
		}
		if err := batch.Set(KeyDeclBlock(curBlockID), encoded); err != nil {
			return fmt.Errorf("set decl block %d: %w", curBlockID, err)
		}
		curBlock = curBlock[:0]
		curBlockID++
		inBatch++
		if inBatch >= batchSize {
			if err := flushBatch(); err != nil {
				return fmt.Errorf("flush decl block batch: %w", err)
			}
		}
		return nil
	}

	// Stream-parse files in bounded chunks to keep peak RAM low even on 55k+ files.
	const chunkSize = 256
	buildStart := time.Now()
	for chunkStart := 0; chunkStart < len(relFiles); chunkStart += chunkSize {
		chunkEnd := min(chunkStart+chunkSize, len(relFiles))
		chunkLen := chunkEnd - chunkStart
		results := make([]parsedFileResult, chunkLen)
		jobs := make(chan int, min(chunkLen, workers*4))
		var wg sync.WaitGroup
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for localIdx := range jobs {
					rel := relFiles[chunkStart+localIdx]
					abs := filepath.Join(opts.RepoDir, filepath.FromSlash(rel))
					decls, parseErr := leanparse.ParseFile(abs, rel, tax, ann)
					if parseErr == nil && opts.MaxDeclsPerFile > 0 {
						decls = selectFileDecls(decls, opts.MaxDeclsPerFile)
					}
					results[localIdx] = parsedFileResult{
						relPath: rel,
						decls:   decls,
						err:     parseErr,
					}
				}
			}()
		}
		for i := 0; i < chunkLen; i++ {
			jobs <- i
		}
		close(jobs)
		wg.Wait()

		for _, r := range results {
			if r.err != nil {
				_ = batch.Close()
				return nil, fmt.Errorf("parse %s: %w", r.relPath, r.err)
			}
			modDeclIdx := 0
			var modRefs []leanparse.Ref
			modRefsChecked := false

			for _, d := range r.decls {
				if !modRefsChecked && d.Module != "" {
					modRefsChecked = true
					modRefs = ann.LookupModule(d.Module)
					if len(modRefs) > 0 {
						if _, written := modRefsWritten[d.Module]; !written {
							modRefsWritten[d.Module] = struct{}{}
							encodedRefs, err := json.Marshal(modRefs)
							if err != nil {
								_ = batch.Close()
								return nil, fmt.Errorf("marshal modrefs %s: %w", d.Module, err)
							}
							if err := batch.Set(KeyModRefs(d.Module), encodedRefs); err != nil {
								_ = batch.Close()
								return nil, fmt.Errorf("set modrefs %s: %w", d.Module, err)
							}
							inBatch++
							if inBatch >= batchSize {
								if err := flushBatch(); err != nil {
									return nil, fmt.Errorf("flush modrefs batch: %w", err)
								}
							}
						}
					}
				}

				nextID++
				rec := DeclRecord{
					ID:      nextID,
					Name:    d.Name,
					Short:   d.Short,
					Kind:    d.Kind,
					Area:    d.Area,
					Subarea: d.Subarea,
					Module:  d.Module,
					File:    d.File,
					Line:    d.Line,
					Sig:     d.Sig,
					Doc:     d.Doc,
					Mega:    d.Mega,
					Refs:    d.Refs,
				}
				curBlock = append(curBlock, rec)
				if len(curBlock) == DeclBlockSize {
					if err := flushDeclBlock(); err != nil {
						_ = batch.Close()
						return nil, err
					}
				}

				if len(rec.Refs) > 0 || len(modRefs) > 0 {
					annotatedCount++
				}
				if rec.Area != "" {
					areaPostings[rec.Area] = append(areaPostings[rec.Area], nextID)
				}
				if rec.Kind != "" {
					kindPostings[rec.Kind] = append(kindPostings[rec.Kind], nextID)
				}
				if rec.Module != "" {
					modPostings[rec.Module] = append(modPostings[rec.Module], nextID)
				}
				if rec.Mega {
					megaPostings = append(megaPostings, nextID)
				}
				isCarrier := leanparse.IsCarrierKind(rec.Kind)
				if isCarrier {
					carrierPostings = append(carrierPostings, nextID)
				}

				// Index module-level citation tokens for carriers, megatheorems, and the
				// first 5 decls in the module so author/title searches find them without
				// bloating postings across every auxiliary lemma.
				var extraRefs []leanparse.Ref
				if len(rec.Refs) == 0 && len(modRefs) > 0 && (modDeclIdx < 5 || isCarrier || rec.Mega) {
					extraRefs = modRefs
				}
				for _, tok := range TokenizeDeclWithExtraRefs(&rec, extraRefs) {
					tokPostings[tok] = append(tokPostings[tok], nextID)
				}
				modDeclIdx++
			}
		}

		if chunkEnd%5000 < chunkSize || chunkEnd == len(relFiles) {
			if len(relFiles) >= 1000 {
				fmt.Fprintf(os.Stderr, "[treedb-index] parsed %d/%d files (%d decls, %d tokens) in %s\n",
					chunkEnd, len(relFiles), nextID, len(tokPostings), time.Since(buildStart).Round(time.Millisecond))
			}
		}
	}
	if err := flushDeclBlock(); err != nil {
		_ = batch.Close()
		return nil, err
	}
	if err := flushBatch(); err != nil {
		return nil, fmt.Errorf("flush final decl batch: %w", err)
	}
	if err := db.Checkpoint(); err != nil {
		_ = batch.Close()
		return nil, fmt.Errorf("checkpoint after decls: %w", err)
	}

	writePostingMap := func(prefixFn func(string) []byte, m map[string][]uint32) error {
		keys := make([]string, 0, len(m))
		for k := range m {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if err := batch.Set(prefixFn(k), EncodePostings(m[k])); err != nil {
				return err
			}
			inBatch++
			if inBatch >= batchSize {
				if err := flushBatch(); err != nil {
					return err
				}
			}
		}
		return nil
	}

	if err := writePostingMap(KeyTok, tokPostings); err != nil {
		_ = batch.Close()
		return nil, fmt.Errorf("write tok postings: %w", err)
	}
	if err := writePostingMap(KeyArea, areaPostings); err != nil {
		_ = batch.Close()
		return nil, fmt.Errorf("write area postings: %w", err)
	}
	if err := writePostingMap(KeyKind, kindPostings); err != nil {
		_ = batch.Close()
		return nil, fmt.Errorf("write kind postings: %w", err)
	}
	if err := writePostingMap(KeyMod, modPostings); err != nil {
		_ = batch.Close()
		return nil, fmt.Errorf("write mod postings: %w", err)
	}
	if len(megaPostings) > 0 {
		if err := batch.Set(KeyMegaAll, EncodePostings(megaPostings)); err != nil {
			_ = batch.Close()
			return nil, fmt.Errorf("write mega postings: %w", err)
		}
		inBatch++
	}
	if len(carrierPostings) > 0 {
		if err := batch.Set(KeyCarrierAll, EncodePostings(carrierPostings)); err != nil {
			_ = batch.Close()
			return nil, fmt.Errorf("write carrier postings: %w", err)
		}
		inBatch++
	}

	areas := sortedFacets(areaPostings)
	kinds := sortedFacets(kindPostings)
	manifest := &Manifest{
		SchemaVersion:    SchemaVersion,
		CommitSHA:        opts.CommitSHA,
		BuiltAt:          time.Now().UTC().Format(time.RFC3339),
		TotalFiles:       len(relFiles),
		TotalDecls:       int(nextID),
		MegatheoremCount: len(megaPostings),
		AnnotatedCount:   annotatedCount,
		Areas:            areas,
		Kinds:            kinds,
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		_ = batch.Close()
		return nil, fmt.Errorf("marshal manifest: %w", err)
	}
	if err := batch.Set(KeyManifest, manifestBytes); err != nil {
		_ = batch.Close()
		return nil, fmt.Errorf("write manifest: %w", err)
	}
	inBatch++
	if err := flushBatch(); err != nil {
		return nil, fmt.Errorf("flush postings batch: %w", err)
	}
	if err := batch.Close(); err != nil {
		return nil, fmt.Errorf("close batch: %w", err)
	}

	if err := db.Checkpoint(); err != nil {
		return nil, fmt.Errorf("final checkpoint: %w", err)
	}
	if err := db.Close(); err != nil {
		return nil, fmt.Errorf("close db: %w", err)
	}
	closed = true
	return manifest, nil
}

func sortedFacets(m map[string][]uint32) []FacetCount {
	out := make([]FacetCount, 0, len(m))
	for k, v := range m {
		out = append(out, FacetCount{Name: k, Count: len(v)})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Name < out[j].Name
	})
	return out
}

// Keep a compile-time reference to treedb.DB for clarity.
var _ *treedb.DB
