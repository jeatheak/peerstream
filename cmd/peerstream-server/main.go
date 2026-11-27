package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"peerstream/internal/buildinfo"
	"peerstream/internal/relay"
	"syscall"
)

func main() {
	address := flag.String("listen", ":47393", "LAN signaling listen address; use a specific LAN IP to select an interface")
	showVersion := flag.Bool("version", false, "print application version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println(buildinfo.String())
		return
	}
	if flag.NArg() > 0 {
		*address = flag.Arg(0)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	log.Printf("PeerStream signaling appliance listening on %s", *address)
	if err := relay.New().Run(ctx, *address); err != nil {
		log.Fatal(err)
	}
}
