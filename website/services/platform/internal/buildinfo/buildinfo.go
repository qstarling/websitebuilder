// Package buildinfo says which build of the service is running.
//
// A release sets Version, Commit and Date with the linker:
//
//	go build -ldflags "-X <module>/internal/buildinfo.Version=v1.2.3 -X ….Commit=<sha> -X ….Date=<RFC 3339>"
//
// with the date of the commit (SOURCE_DATE_EPOCH), so the same commit always
// builds the same binary. A build without them still reports its Go version
// and, from a git checkout, the commit Go stamped into it.
//
// It is a copy of the asset pipeline's internal/buildinfo: Go cannot import an
// internal package across modules. Keep the two in step.
package buildinfo

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"runtime/debug"
	"strings"
)

// Set with -ldflags -X by release builds.
var (
	Version = ""
	Commit  = ""
	Date    = ""
)

// Info describes a build.
type Info struct {
	Version string `json:"version"`
	Commit  string `json:"commit"`
	Date    string `json:"date"`
	Go      string `json:"go"`
	// Modified is set when Go stamped a build of a checkout with uncommitted changes.
	Modified bool `json:"modified,omitempty"`
}

// Get is the running binary's build.
func Get() Info {
	bi, _ := debug.ReadBuildInfo()
	return fill(Info{Version: Version, Commit: Commit, Date: Date}, bi)
}

// fill completes what the linker did not set from what Go stamped into the binary.
func fill(info Info, bi *debug.BuildInfo) Info {
	if bi != nil {
		info.Go = bi.GoVersion
		if v := bi.Main.Version; info.Version == "" && v != "" && v != "(devel)" {
			info.Version = v
		}
		for _, s := range bi.Settings {
			switch {
			case s.Key == "vcs.revision" && info.Commit == "":
				info.Commit = s.Value
			case s.Key == "vcs.time" && info.Date == "":
				info.Date = s.Value
			case s.Key == "vcs.modified":
				info.Modified = s.Value == "true"
			}
		}
	}
	if info.Version == "" {
		info.Version = "dev"
	}
	return info
}

// String is one line for people and logs, e.g. "v1.2.3 (commit 1db3b6b, 2026-12-01T10:00:00Z, go1.26.12)".
func (i Info) String() string {
	var parts []string
	if i.Commit != "" {
		commit := i.Commit[:min(len(i.Commit), 12)]
		if i.Modified {
			commit += ", modified"
		}
		parts = append(parts, "commit "+commit)
	}
	for _, s := range []string{i.Date, i.Go} {
		if s != "" {
			parts = append(parts, s)
		}
	}
	if len(parts) == 0 {
		return i.Version
	}
	return fmt.Sprintf("%s (%s)", i.Version, strings.Join(parts, ", "))
}

// Command runs `<name> version [-json]`, printing Get as a line or as JSON.
func Command(name string, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("version", flag.ContinueOnError)
	fs.SetOutput(stderr)
	asJSON := fs.Bool("json", false, "print the build as a JSON object")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		fmt.Fprintf(stderr, "Usage: %s version [-json]\n", name)
		return 2
	}
	info := Get()
	if *asJSON {
		_ = json.NewEncoder(stdout).Encode(info)
	} else {
		fmt.Fprintln(stdout, name, info)
	}
	return 0
}
