//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

func disks() []Disk {
	proc := syscall.NewLazyDLL("kernel32.dll").NewProc("GetDiskFreeSpaceExW")
	path, _ := syscall.UTF16PtrFromString(`C:\`)
	var free, total, totalFree uint64
	r, _, _ := proc.Call(uintptr(unsafe.Pointer(path)), uintptr(unsafe.Pointer(&free)), uintptr(unsafe.Pointer(&total)), uintptr(unsafe.Pointer(&totalFree)))
	if r == 0 {
		return []Disk{}
	}
	return []Disk{{Mount: "C:", SizeGb: round1(float64(total) / (1 << 30)), FreeGb: round1(float64(free) / (1 << 30))}}
}
