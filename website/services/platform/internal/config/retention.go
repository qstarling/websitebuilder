package config

import (
	"flag"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/retention"
)

// RetentionFlags are the retention policy's flags, shared by serve and
// `pb-api retention run`.
type RetentionFlags struct {
	mode                      *string
	keepAll, keepDaily, purge *days
}

// RegisterRetentionFlags adds the retention flags to fs.
func RegisterRetentionFlags(fs *flag.FlagSet) *RetentionFlags {
	def := retention.DefaultPolicy()
	f := &RetentionFlags{
		mode:      fs.String("retention", "on", "prune old autosaves' documents and purge deleted projects: on or off"),
		keepAll:   &days{def.KeepAll},
		keepDaily: &days{def.KeepDaily},
		purge:     &days{def.PurgeDeletedAfter},
	}
	fs.Var(f.keepAll, "retain-all", "keep every autosave this long, e.g. 14d (0: forever)")
	fs.Var(f.keepDaily, "retain-daily", "then keep each configuration's last autosave of each day this long (0: forever)")
	fs.Var(f.purge, "purge-deleted-after", "purge a deleted project this long after its deletion (0: never)")
	return f
}

// Policy is the policy the flags set.
func (f *RetentionFlags) Policy() (retention.Policy, error) {
	p := retention.Policy{
		Off: *f.mode == "off", KeepAll: f.keepAll.d, KeepDaily: f.keepDaily.d, PurgeDeletedAfter: f.purge.d,
	}
	if *f.mode != "on" && *f.mode != "off" {
		return p, fmt.Errorf("-retention %q must be on or off", *f.mode)
	}
	if p.KeepDaily != 0 && p.KeepDaily < p.KeepAll {
		return p, fmt.Errorf("-retain-daily %s is shorter than -retain-all %s", f.keepDaily, f.keepAll)
	}
	return p, nil
}

// days is a duration flag that also takes whole days, as 14d.
type days struct{ d time.Duration }

func (v *days) String() string {
	if v.d%retention.Day == 0 {
		return strconv.FormatInt(int64(v.d/retention.Day), 10) + "d"
	}
	return v.d.String()
}

func (v *days) Set(s string) error {
	if n, ok := strings.CutSuffix(s, "d"); ok {
		count, err := strconv.Atoi(n)
		if err != nil || count < 0 {
			return fmt.Errorf("%q is not a number of days", s)
		}
		v.d = time.Duration(count) * retention.Day
		return nil
	}
	d, err := time.ParseDuration(s)
	if err != nil || d < 0 {
		return fmt.Errorf("%q is not a duration such as 14d or 36h", s)
	}
	v.d = d
	return nil
}
