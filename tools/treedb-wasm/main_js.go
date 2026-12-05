//go:build js && wasm

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"syscall/js"

	"github.com/snissn/formal-papers/tools/internal/searchdb"
)

type request struct {
	args  js.Value
	reply js.Value
}

func main() {
	queue := make(chan request, 1)
	handler := js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) != 2 || args[1].Type() != js.TypeFunction {
			return false
		}
		select {
		case queue <- request{args[0], args[1]}:
			return true
		default:
			return false
		}
	})
	defer handler.Release()

	js.Global().Set("treedbRequest", handler)
	js.Global().Call("treedbReady")

	var eng *searchdb.Engine
	for req := range queue {
		next, result, err := dispatch(eng, req.args)
		eng = next
		if err != nil {
			req.reply.Invoke(jsError(err), js.Null())
		} else {
			req.reply.Invoke(js.Null(), result)
		}
	}
}

func jsError(err error) js.Value {
	obj := js.Global().Get("Object").New()
	obj.Set("error", err.Error())
	return obj
}

func jsJSON(v any) (js.Value, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return js.Null(), err
	}
	return js.Global().Get("JSON").Call("parse", string(b)), nil
}

func stringField(a js.Value, key, def string) string {
	v := a.Get(key)
	if v.Type() == js.TypeString {
		return v.String()
	}
	return def
}

func boolField(a js.Value, key string) bool {
	v := a.Get(key)
	if v.Type() == js.TypeBoolean {
		return v.Bool()
	}
	return false
}

func intField(a js.Value, key string, def int) int {
	v := a.Get(key)
	if v.Type() == js.TypeNumber {
		return v.Int()
	}
	return def
}

func dispatch(eng *searchdb.Engine, a js.Value) (*searchdb.Engine, js.Value, error) {
	null := js.Null()
	if a.Type() != js.TypeObject || a.IsNull() || a.Get("op").Type() != js.TypeString {
		return eng, null, errors.New("invalid TreeDB request")
	}
	op := a.Get("op").String()

	if op == "open" {
		if eng != nil {
			_ = eng.Close()
			eng = nil
		}
		dir := stringField(a, "dir", "/db")
		next, err := searchdb.OpenEngine(dir)
		if err != nil {
			return nil, null, err
		}
		out, err := jsJSON(map[string]any{
			"ok":       true,
			"manifest": next.Manifest(),
		})
		if err != nil {
			_ = next.Close()
			return nil, null, err
		}
		return next, out, nil
	}

	if eng == nil {
		return nil, null, errors.New("TreeDB is not open")
	}

	switch op {
	case "close":
		err := eng.Close()
		out, jErr := jsJSON(map[string]any{"ok": true})
		if err != nil {
			return nil, null, err
		}
		return nil, out, jErr

	case "stats":
		out, err := jsJSON(eng.Stats())
		return eng, out, err

	case "search":
		q := searchdb.SearchQuery{
			Q:            stringField(a, "q", ""),
			Area:         stringField(a, "area", ""),
			Kind:         stringField(a, "kind", ""),
			MegaOnly:     boolField(a, "megaOnly"),
			CarriersOnly: boolField(a, "carriersOnly"),
			Sort:         stringField(a, "sort", "relevance"),
			Limit:        intField(a, "limit", searchdb.DefaultSearchLimit),
			Offset:       intField(a, "offset", 0),
		}
		res, err := eng.Search(q)
		if err != nil {
			return eng, null, err
		}
		out, err := jsJSON(res)
		return eng, out, err

	case "module":
		mod := stringField(a, "module", "")
		if mod == "" {
			return eng, null, errors.New("module parameter is required")
		}
		res, err := eng.Module(mod)
		if err != nil {
			return eng, null, err
		}
		out, err := jsJSON(res)
		return eng, out, err

	default:
		return eng, null, fmt.Errorf("unknown TreeDB operation %q", op)
	}
}
