package searchdb

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"time"

	treedb "github.com/snissn/gomap/TreeDB"
)

const (
	maxPrefixExpansionTokens = 32
	prefixExpandThreshold    = 25
	maxRankHydrate           = 250
)

// Engine executes fast posting-list queries and facet aggregations against a
// read-only TreeDB search index.
type Engine struct {
	db       *treedb.DB
	manifest Manifest

	mu           sync.RWMutex
	facetsLoaded bool
	areaLists    map[string][]uint32
	kindLists    map[string][]uint32
	megaList     []uint32
	carrierList  []uint32
	megaSet      map[uint32]struct{}
	carrierSet   map[uint32]struct{}
}

// OpenEngine opens dir in read-only mode and initializes an Engine.
func OpenEngine(dir string) (*Engine, error) {
	db, err := OpenReadOnly(dir)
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

// NewEngine wraps an already-open *treedb.DB and reads meta:manifest.
func NewEngine(db *treedb.DB) (*Engine, error) {
	if db == nil {
		return nil, errors.New("nil treedb")
	}
	raw, err := db.Get(KeyManifest)
	if err != nil {
		return nil, fmt.Errorf("read meta:manifest: %w", err)
	}
	if len(raw) == 0 {
		return nil, errors.New("missing meta:manifest in TreeDB")
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("parse meta:manifest: %w", err)
	}
	return &Engine{
		db:       db,
		manifest: m,
	}, nil
}

// Close closes the underlying TreeDB.
func (e *Engine) Close() error {
	if e == nil || e.db == nil {
		return nil
	}
	return e.db.Close()
}

// Manifest returns a copy of the loaded index manifest.
func (e *Engine) Manifest() Manifest {
	return e.manifest
}

// Stats returns the corpus manifest and top-level area/kind counts.
func (e *Engine) Stats() StatsResult {
	return StatsResult{
		Manifest: e.manifest,
		Areas:    e.manifest.Areas,
		Kinds:    e.manifest.Kinds,
	}
}

func (e *Engine) loadPostings(key []byte) ([]uint32, error) {
	raw, err := e.db.Get(key)
	if err != nil || len(raw) == 0 {
		return nil, err
	}
	return DecodePostings(raw)
}

func (e *Engine) ensureFacets() error {
	e.mu.RLock()
	if e.facetsLoaded {
		e.mu.RUnlock()
		return nil
	}
	e.mu.RUnlock()

	e.mu.Lock()
	defer e.mu.Unlock()
	if e.facetsLoaded {
		return nil
	}
	e.areaLists = make(map[string][]uint32, len(e.manifest.Areas))
	for _, a := range e.manifest.Areas {
		ids, err := e.loadPostings(KeyArea(a.Name))
		if err != nil {
			return err
		}
		e.areaLists[a.Name] = ids
	}
	e.kindLists = make(map[string][]uint32, len(e.manifest.Kinds))
	for _, k := range e.manifest.Kinds {
		ids, err := e.loadPostings(KeyKind(k.Name))
		if err != nil {
			return err
		}
		e.kindLists[k.Name] = ids
	}
	mega, err := e.loadPostings(KeyMegaAll)
	if err != nil {
		return err
	}
	e.megaList = mega
	e.megaSet = make(map[uint32]struct{}, len(mega))
	for _, id := range mega {
		e.megaSet[id] = struct{}{}
	}
	carrier, err := e.loadPostings(KeyCarrierAll)
	if err != nil {
		return err
	}
	e.carrierList = carrier
	e.carrierSet = make(map[uint32]struct{}, len(carrier))
	for _, id := range carrier {
		e.carrierSet[id] = struct{}{}
	}
	e.facetsLoaded = true
	return nil
}

func (e *Engine) loadPrefixPostings(prefix string) (exact []uint32, expanded []uint32, err error) {
	exact, err = e.loadPostings(KeyTok(prefix))
	if err != nil {
		return nil, nil, err
	}
	if len(prefix) < 2 || len(exact) >= prefixExpandThreshold {
		return exact, exact, nil
	}
	lo := KeyTok(prefix)
	hi := make([]byte, len(lo)+1)
	copy(hi, lo)
	hi[len(lo)] = 0xff

	it, err := e.db.Iterator(lo, hi)
	if err != nil {
		return exact, exact, err
	}
	defer func() { _ = it.Close() }()

	lists := make([][]uint32, 0, 8)
	if len(exact) > 0 {
		lists = append(lists, exact)
	}
	scanned := 0
	for ; it.Valid() && scanned < maxPrefixExpansionTokens; it.Next() {
		k := string(it.Key())
		if !strings.HasPrefix(k, "tok:"+prefix) {
			break
		}
		if k == "tok:"+prefix {
			continue
		}
		ids, decErr := DecodePostings(it.Value())
		if decErr != nil {
			return nil, nil, decErr
		}
		if len(ids) > 0 {
			lists = append(lists, ids)
			scanned++
		}
	}
	if err := it.Error(); err != nil {
		return nil, nil, err
	}
	return exact, UnionPostings(lists), nil
}

// Search executes a full-text + faceted search query. Posting-list intersection
// and facet counting run strictly on uint32 docID lists before hydrating only
// the bounded result page.
func (e *Engine) Search(q SearchQuery) (SearchResult, error) {
	start := time.Now()
	if err := e.ensureFacets(); err != nil {
		return SearchResult{}, err
	}

	limit := q.Limit
	if limit <= 0 {
		limit = DefaultSearchLimit
	}
	if limit > MaxSearchLimit {
		limit = MaxSearchLimit
	}
	offset := q.Offset
	if offset < 0 {
		offset = 0
	}

	terms := TokenizeQuery(q.Q)
	var filterLists [][]uint32

	// Collect filter posting lists.
	if q.Area != "" {
		ids := e.areaLists[q.Area]
		if len(ids) == 0 {
			return emptyResult(start), nil
		}
		filterLists = append(filterLists, ids)
	}
	if q.Kind != "" {
		ids := e.kindLists[q.Kind]
		if len(ids) == 0 {
			return emptyResult(start), nil
		}
		filterLists = append(filterLists, ids)
	}
	if q.MegaOnly {
		if len(e.megaList) == 0 {
			return emptyResult(start), nil
		}
		filterLists = append(filterLists, e.megaList)
	}
	if q.CarriersOnly {
		if len(e.carrierList) == 0 {
			return emptyResult(start), nil
		}
		filterLists = append(filterLists, e.carrierList)
	}

	// Collect term posting lists (with bounded prefix expansion on the last term).
	var exactLastSet map[uint32]struct{}
	termLists := make([][]uint32, 0, len(terms))
	for i, term := range terms {
		var ids []uint32
		var err error
		if i == len(terms)-1 {
			var exact []uint32
			exact, ids, err = e.loadPrefixPostings(term)
			if err != nil {
				return SearchResult{}, err
			}
			if len(exact) > 0 && len(exact) < len(ids) {
				exactLastSet = make(map[uint32]struct{}, len(exact))
				for _, id := range exact {
					exactLastSet[id] = struct{}{}
				}
			}
		} else {
			ids, err = e.loadPostings(KeyTok(term))
			if err != nil {
				return SearchResult{}, err
			}
		}
		if len(ids) == 0 {
			return emptyResult(start), nil
		}
		termLists = append(termLists, ids)
	}

	allLists := make([][]uint32, 0, len(filterLists)+len(termLists))
	allLists = append(allLists, filterLists...)
	allLists = append(allLists, termLists...)

	// Browse mode with no query terms and no active filters.
	if len(allLists) == 0 {
		total := e.manifest.TotalDecls
		facets := Facets{
			Areas:        e.manifest.Areas,
			Kinds:        e.manifest.Kinds,
			Megatheorems: len(e.megaList),
			Carriers:     len(e.carrierList),
		}
		if offset >= total {
			return SearchResult{
				Hits:      []DeclRecord{},
				Total:     total,
				Facets:    facets,
				ElapsedMs: elapsedMs(start),
			}, nil
		}
		end := min(total, offset+limit)
		hits := make([]DeclRecord, 0, end-offset)
		for id := uint32(offset + 1); id <= uint32(end); id++ {
			rec, err := e.hydrateDecl(id)
			if err != nil {
				return SearchResult{}, err
			}
			hits = append(hits, rec)
		}
		return SearchResult{
			Hits:      hits,
			Total:     total,
			Facets:    facets,
			ElapsedMs: elapsedMs(start),
		}, nil
	}

	// Intersect smallest lists first.
	sort.Slice(allLists, func(i, j int) bool { return len(allLists[i]) < len(allLists[j]) })
	candidates := allLists[0]
	for i := 1; i < len(allLists); i++ {
		candidates = IntersectPostings(candidates, allLists[i])
		if len(candidates) == 0 {
			return emptyResult(start), nil
		}
	}

	// Compute live facet histograms strictly on uint32 docID lists.
	facets := e.computeFacets(candidates)
	total := len(candidates)
	if offset >= total {
		return SearchResult{
			Hits:      []DeclRecord{},
			Total:     total,
			Facets:    facets,
			ElapsedMs: elapsedMs(start),
		}, nil
	}

	// Pre-rank candidates on uint32 IDs when there are many matches, then
	// hydrate only the bounded window.
	sortMode := strings.ToLower(strings.TrimSpace(q.Sort))
	if sortMode == "" {
		sortMode = "relevance"
	}

	if len(terms) == 0 && sortMode == "relevance" {
		// Pure filtered browse: paginate directly without hydrating extra docs.
		end := min(total, offset+limit)
		hits := make([]DeclRecord, 0, end-offset)
		for _, id := range candidates[offset:end] {
			rec, err := e.hydrateDecl(id)
			if err != nil {
				return SearchResult{}, err
			}
			hits = append(hits, rec)
		}
		return SearchResult{
			Hits:      hits,
			Total:     total,
			Facets:    facets,
			ElapsedMs: elapsedMs(start),
		}, nil
	}

	// Select top candidate IDs for hydration.
	windowCap := max(maxRankHydrate, offset+limit)
	selectedIDs := candidates
	if len(candidates) > windowCap {
		selectedIDs = e.selectTopIDs(candidates, termLists, exactLastSet, windowCap)
	}

	hydrated := make([]scoredDecl, 0, len(selectedIDs))
	qLower := strings.ToLower(strings.TrimSpace(q.Q))
	idfSum := 0.0
	totalDocs := float64(max(1, e.manifest.TotalDecls))
	for _, tl := range termLists {
		idfSum += math.Log1p(totalDocs / float64(max(1, len(tl))))
	}

	for _, id := range selectedIDs {
		rec, err := e.hydrateDecl(id)
		if err != nil {
			return SearchResult{}, err
		}
		score := idfSum
		if exactLastSet != nil {
			if _, ok := exactLastSet[id]; ok {
				score += 4.0
			}
		}
		if qLower != "" {
			shortLow := strings.ToLower(rec.Short)
			nameLow := strings.ToLower(rec.Name)
			switch {
			case shortLow == qLower || nameLow == qLower:
				score += 100.0
			case strings.HasPrefix(shortLow, qLower):
				score += 50.0
			case strings.Contains(shortLow, qLower):
				score += 25.0
			case strings.Contains(nameLow, qLower):
				score += 15.0
			}
			for _, term := range terms {
				if shortLow == term {
					score += 20.0
				} else if strings.HasPrefix(shortLow, term) {
					score += 10.0
				} else if strings.Contains(shortLow, term) {
					score += 6.0
				}
			}
		}
		if rec.Mega {
			score += 3.0
		}
		if _, ok := e.carrierSet[id]; ok {
			score += 1.5
		}
		hydrated = append(hydrated, scoredDecl{rec: rec, score: score})
	}

	switch sortMode {
	case "name":
		sort.Slice(hydrated, func(i, j int) bool {
			if hydrated[i].rec.Short != hydrated[j].rec.Short {
				return hydrated[i].rec.Short < hydrated[j].rec.Short
			}
			return hydrated[i].rec.Name < hydrated[j].rec.Name
		})
	case "area":
		sort.Slice(hydrated, func(i, j int) bool {
			if hydrated[i].rec.Area != hydrated[j].rec.Area {
				return hydrated[i].rec.Area < hydrated[j].rec.Area
			}
			if hydrated[i].rec.Subarea != hydrated[j].rec.Subarea {
				return hydrated[i].rec.Subarea < hydrated[j].rec.Subarea
			}
			return hydrated[i].rec.Short < hydrated[j].rec.Short
		})
	default: // relevance
		sort.Slice(hydrated, func(i, j int) bool {
			if hydrated[i].score != hydrated[j].score {
				return hydrated[i].score > hydrated[j].score
			}
			if len(hydrated[i].rec.Short) != len(hydrated[j].rec.Short) {
				return len(hydrated[i].rec.Short) < len(hydrated[j].rec.Short)
			}
			return hydrated[i].rec.ID < hydrated[j].rec.ID
		})
	}

	if offset >= len(hydrated) {
		return SearchResult{
			Hits:      []DeclRecord{},
			Total:     total,
			Facets:    facets,
			ElapsedMs: elapsedMs(start),
		}, nil
	}
	end := min(len(hydrated), offset+limit)
	hits := make([]DeclRecord, 0, end-offset)
	for _, s := range hydrated[offset:end] {
		hits = append(hits, s.rec)
	}
	return SearchResult{
		Hits:      hits,
		Total:     total,
		Facets:    facets,
		ElapsedMs: elapsedMs(start),
	}, nil
}

type scoredDecl struct {
	rec   DeclRecord
	score float64
}

func (e *Engine) selectTopIDs(candidates []uint32, _ [][]uint32, exactLastSet map[uint32]struct{}, capN int) []uint32 {
	type idScore struct {
		id    uint32
		score int
	}
	scored := make([]idScore, len(candidates))
	for i, id := range candidates {
		s := 0
		if exactLastSet != nil {
			if _, ok := exactLastSet[id]; ok {
				s += 8
			}
		}
		if _, ok := e.megaSet[id]; ok {
			s += 4
		}
		if _, ok := e.carrierSet[id]; ok {
			s += 2
		}
		scored[i] = idScore{id: id, score: s}
	}
	sort.Slice(scored, func(i, j int) bool {
		if scored[i].score != scored[j].score {
			return scored[i].score > scored[j].score
		}
		return scored[i].id < scored[j].id
	})
	if len(scored) > capN {
		scored = scored[:capN]
	}
	out := make([]uint32, len(scored))
	for i, s := range scored {
		out[i] = s.id
	}
	return out
}

func (e *Engine) computeFacets(candidates []uint32) Facets {
	areas := make([]FacetCount, 0, len(e.manifest.Areas))
	for _, a := range e.manifest.Areas {
		c := IntersectCount(candidates, e.areaLists[a.Name])
		if c > 0 {
			areas = append(areas, FacetCount{Name: a.Name, Count: c})
		}
	}
	sort.Slice(areas, func(i, j int) bool {
		if areas[i].Count != areas[j].Count {
			return areas[i].Count > areas[j].Count
		}
		return areas[i].Name < areas[j].Name
	})

	kinds := make([]FacetCount, 0, len(e.manifest.Kinds))
	for _, k := range e.manifest.Kinds {
		c := IntersectCount(candidates, e.kindLists[k.Name])
		if c > 0 {
			kinds = append(kinds, FacetCount{Name: k.Name, Count: c})
		}
	}
	sort.Slice(kinds, func(i, j int) bool {
		if kinds[i].Count != kinds[j].Count {
			return kinds[i].Count > kinds[j].Count
		}
		return kinds[i].Name < kinds[j].Name
	})

	return Facets{
		Areas:        areas,
		Kinds:        kinds,
		Megatheorems: IntersectCount(candidates, e.megaList),
		Carriers:     IntersectCount(candidates, e.carrierList),
	}
}

func (e *Engine) hydrateDecl(id uint32) (DeclRecord, error) {
	raw, err := e.db.Get(KeyDecl(id))
	if err != nil {
		return DeclRecord{}, fmt.Errorf("get decl %d: %w", id, err)
	}
	if len(raw) == 0 {
		return DeclRecord{}, fmt.Errorf("missing decl %d", id)
	}
	var rec DeclRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return DeclRecord{}, fmt.Errorf("unmarshal decl %d: %w", id, err)
	}
	return rec, nil
}

// Module returns all declarations indexed for the given Lean module name.
func (e *Engine) Module(module string) (ModuleResult, error) {
	ids, err := e.loadPostings(KeyMod(module))
	if err != nil {
		return ModuleResult{}, err
	}
	decls := make([]DeclRecord, 0, len(ids))
	file := ""
	for _, id := range ids {
		rec, err := e.hydrateDecl(id)
		if err != nil {
			return ModuleResult{}, err
		}
		if file == "" {
			file = rec.File
		}
		decls = append(decls, rec)
	}
	return ModuleResult{
		Module: module,
		File:   file,
		Decls:  decls,
	}, nil
}

func emptyResult(start time.Time) SearchResult {
	return SearchResult{
		Hits:  []DeclRecord{},
		Total: 0,
		Facets: Facets{
			Areas: []FacetCount{},
			Kinds: []FacetCount{},
		},
		ElapsedMs: elapsedMs(start),
	}
}

func elapsedMs(start time.Time) float64 {
	return float64(time.Since(start).Microseconds()) / 1000.0
}
