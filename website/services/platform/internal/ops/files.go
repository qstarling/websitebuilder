package ops

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
)

// link is os.Link; a test replaces it to stand for a file system without
// hard links.
var link = os.Link

// placeNew puts the finished file tmp at out, which must not exist, and
// never replaces a file there, even one made a moment ago. A hard link does
// that in one step; where the file system has none (vfat, some CIFS
// mounts), tmp is copied into a file only this call created.
func placeNew(tmp, out string) error {
	err := link(tmp, out)
	if err == nil || errors.Is(err, fs.ErrExist) {
		return err
	}
	if copyErr := CopyPrivate(tmp, out); copyErr != nil {
		return fmt.Errorf("link the backup into place: %v; copy it: %w", err, copyErr)
	}
	return nil
}

// syncPrivate makes a file readable by its owner only, and syncs it to disk.
func syncPrivate(path string) error {
	if err := os.Chmod(path, 0o600); err != nil {
		return err
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	err = f.Sync()
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}

// CopyPrivate copies a file to a new one only its owner can read, synced to disk.
func CopyPrivate(from, to string) error {
	src, err := os.Open(from)
	if err != nil {
		return err
	}
	defer src.Close()
	return WritePrivate(to, src)
}

// WritePrivate writes r to a new file only its owner can read, synced to
// disk. It refuses a path that exists, and removes the file it made if
// writing it fails, so the path never holds part of r.
func WritePrivate(path string, r io.Reader) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(f, r)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(path)
	}
	return err
}
