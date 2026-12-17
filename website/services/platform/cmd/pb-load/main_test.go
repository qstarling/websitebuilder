package main

import (
	"context"
	"strings"
	"testing"
)

func TestFlags(t *testing.T) {
	for _, args := range [][]string{
		{},
		{"-url", "ftp://x"},
		{"-url", "https://x", "extra"},
		{"-url", "https://x", "-invite", "code"},
		{"-users", "x"},
	} {
		var out, errs strings.Builder
		if code := run(context.Background(), args, &out, &errs); code != 2 {
			t.Errorf("%q: exit %d, want 2 (%s)", args, code, errs.String())
		}
	}
	tg, sc, err := parse([]string{"-url", "https://b.example.com/x", "-users", "1", "-invite", "c"}, &strings.Builder{})
	if err != nil || tg.BaseURL != "https://b.example.com" || tg.Origin != tg.BaseURL || sc.Users != 1 || sc.Invite != "c" {
		t.Fatalf("%+v %+v %v", tg, sc, err)
	}
}

func TestVersion(t *testing.T) {
	var out, errs strings.Builder
	if code := run(context.Background(), []string{"version"}, &out, &errs); code != 0 || !strings.HasPrefix(out.String(), "pb-load ") {
		t.Errorf("version: %d %q", code, out.String())
	}
}
