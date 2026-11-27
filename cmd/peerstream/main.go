package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"peerstream/internal/buildinfo"
	"peerstream/internal/peer"
	"peerstream/web"
	"strings"
	"syscall"
)

func main() {
	listen := flag.String("listen", peer.ListenAddress(), "loopback UI address")
	noBrowser := flag.Bool("no-browser", false, "serve the UI without opening a browser")
	noDiscovery := flag.Bool("no-discovery", false, "start without mDNS network discovery (for restricted/corporate networks)")
	showVersion := flag.Bool("version", false, "print application version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println(buildinfo.String())
		return
	}
	peer.SetAssets(web.Assets)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	a := peer.New(false)
	envNoDiscovery := strings.TrimSpace(os.Getenv("PEERSTREAM_NO_DISCOVERY"))
	if *noDiscovery || envNoDiscovery == "1" || strings.EqualFold(envNoDiscovery, "true") {
		a.SetNoDiscovery(true)
	}
	if err := a.SetListenAddress(*listen); err != nil {
		peer.LogError(err)
		os.Exit(1)
	}
	if err := a.Run(ctx, !*noBrowser); err != nil {
		peer.LogError(err)
		os.Exit(1)
	}
}
