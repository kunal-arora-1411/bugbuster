// The example service in Go: the same small orders API as ../service.mjs, doing the same work per
// request and failing the same share of them. run.mjs runs it without telemetry, with BugBuster
// (direct or through a local Agent) and with OpenTelemetry, so the only difference between the
// runs is the telemetry.
//
//	overhead-service <mode> <collectorUrl> <agentSocket> <failEvery> <kinds>
//
// mode:      none | otel | bugbuster | bugbuster-agent
// failEvery: 0 = no request fails, 10 = every 10th fails, 1 = every request fails
// kinds:     how many different errors the failures are spread over (1 to 10)
//
// Prints {"port": n} once listening. Control routes (not counted as load):
//
//	/__reset     start measuring
//	/__shutdown  the SDK's shutdown (its final flush), timed; replies with everything measured
//	             since /__reset, final flush included, then exits
//
// Linux only: CPU time comes from getrusage, memory from /proc.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/http"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	bugbuster "github.com/kunal-arora-1411/Debuginator/sdks/go"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

var (
	mode      string
	failEvery int64
	kinds     int64
	bbOn      bool
	otelOn    *openTelemetry
	served    atomic.Int64
)

func main() {
	args := append(os.Args[1:], "none", "", "", "0", "1")[:5]
	mode = args[0]
	collectorURL, agentSocket := args[1], args[2]
	failEvery, _ = strconv.ParseInt(args[3], 10, 64)
	kinds, _ = strconv.ParseInt(args[4], 10, 64)
	kinds = max(1, kinds)
	if kinds > int64(len(errorKinds)) {
		fail(fmt.Errorf("at most %d kinds of error", len(errorKinds)))
	}

	switch {
	case strings.HasPrefix(mode, "bugbuster"):
		socket := "/nonexistent/bugbuster.sock" // never an Agent that happens to run here
		if strings.Contains(mode, "agent") {
			socket = agentSocket
		}
		if err := bugbuster.Init(bugbuster.Options{
			Project:         "orders-api",
			APIKey:          "sk_bench",
			Environment:     "bench",
			BackendURL:      collectorURL + "/ingest",
			AgentSocketPath: socket,
		}); err != nil || !bugbuster.Enabled() {
			fail(fmt.Errorf("BugBuster did not start: %v", err))
		}
		bbOn = true
	case mode == "otel":
		otelOn = setUpOpenTelemetry(collectorURL)
	case mode != "none":
		fail(fmt.Errorf("unknown mode %q", mode))
	}

	go probe()

	host := os.Getenv("BENCH_HOST") // 0.0.0.0 when the load comes from another container
	if host == "" {
		host = "127.0.0.1"
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(host, "0"))
	if err != nil {
		fail(err)
	}
	fmt.Printf("{\"port\": %d}\n", listener.Addr().(*net.TCPAddr).Port)

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/__") {
			control(w, r)
			return
		}
		if otelOn != nil {
			otelOn.handle(w, r, handleOrder)
			return
		}
		handleOrder(w, r)
	})
	server := &http.Server{Handler: handler, IdleTimeout: 60 * time.Second}
	if err := server.Serve(listener); err != nil && err != http.ErrServerClosed {
		fail(err)
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}

// --- OpenTelemetry ----------------------------------------------------------------------------

// openTelemetry is OpenTelemetry as a service usually runs it: a server span for every request,
// carried in the request's context (as otelhttp does), the error recorded on it with RecordError
// and status Error, and spans exported in batches over OTLP/protobuf by the batch span processor,
// every setting at its default. Written out by hand to match what otelhttp does per request,
// without its other features, as the Node and Python services do.
type openTelemetry struct {
	provider *sdktrace.TracerProvider
	tracer   trace.Tracer
	exporter *countingExporter
	ended    atomic.Int64
}

// countingExporter counts what the exporter manages to send, so drops are measured rather than
// assumed.
type countingExporter struct {
	sdktrace.SpanExporter
	exported, errorsExported atomic.Int64
}

func (c *countingExporter) ExportSpans(ctx context.Context, spans []sdktrace.ReadOnlySpan) error {
	err := c.SpanExporter.ExportSpans(ctx, spans)
	if err == nil {
		c.exported.Add(int64(len(spans)))
		for _, s := range spans {
			if s.Status().Code == codes.Error {
				c.errorsExported.Add(1)
			}
		}
	}
	return err
}

func setUpOpenTelemetry(collectorURL string) *openTelemetry {
	exporter, err := otlptracehttp.New(context.Background(),
		otlptracehttp.WithEndpointURL(collectorURL+"/v1/traces"))
	if err != nil {
		fail(err)
	}
	counting := &countingExporter{SpanExporter: exporter}
	provider := sdktrace.NewTracerProvider(sdktrace.WithBatcher(counting))
	return &openTelemetry{
		provider: provider,
		tracer:   provider.Tracer("orders-api", trace.WithInstrumentationVersion("1.0.0")),
		exporter: counting,
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(status int) {
	s.status = status
	s.ResponseWriter.WriteHeader(status)
}

func (o *openTelemetry) handle(w http.ResponseWriter, r *http.Request, next http.HandlerFunc) {
	ctx, span := o.tracer.Start(r.Context(), "GET /orders/:id",
		trace.WithSpanKind(trace.SpanKindServer),
		trace.WithAttributes(
			attribute.String("http.request.method", r.Method),
			attribute.String("url.path", r.URL.Path),
			attribute.String("url.scheme", "http"),
			attribute.String("http.route", "/orders/:id"),
			attribute.String("server.address", "127.0.0.1"),
			attribute.String("network.peer.address", r.RemoteAddr),
			attribute.String("user_agent.original", r.UserAgent()),
		))
	recorder := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
	next(recorder, r.WithContext(ctx))
	span.SetAttributes(attribute.Int("http.response.status_code", recorder.status))
	span.End()
	o.ended.Add(1)
}

func (o *openTelemetry) recordError(ctx context.Context, err error) {
	span := trace.SpanFromContext(ctx)
	span.RecordError(err)
	span.SetStatus(codes.Error, err.Error())
}

func (o *openTelemetry) shutdown(ctx context.Context) {
	_ = o.provider.ForceFlush(ctx)
	_ = o.provider.Shutdown(ctx)
}

// --- The app's own work: what every mode pays. -------------------------------------------------

type item struct {
	Sku   string  `json:"sku"`
	Qty   int64   `json:"qty"`
	Price float64 `json:"price"`
}

type order struct {
	ID    string  `json:"id"`
	Items []item  `json:"items"`
	Total float64 `json:"total"`
}

func priceOrder(n int64) order {
	items := make([]item, 0, 12)
	for i := int64(0); i < 12; i++ {
		items = append(items, item{
			Sku:   fmt.Sprintf("sku_%d", (n*7+i)%997),
			Qty:   1 + (n+i)%3,
			Price: 4.99 + float64(i),
		})
	}
	total := 0.0
	for _, it := range items {
		total += float64(it.Qty) * it.Price
	}
	return order{ID: fmt.Sprintf("o_%d", 100000+n), Items: items, Total: math.Round(total*100) / 100}
}

// The error's type is what makes two failures different issues, as in the other services. Go
// names a type by its declaration, so each kind is its own instantiation of one generic type.
type (
	PaymentTimeoutError struct{ msg string }
	PaymentError[K any] struct{ msg string }
	k0                  struct{}
	k1                  struct{}
	k2                  struct{}
	k3                  struct{}
	k4                  struct{}
	k5                  struct{}
	k6                  struct{}
	k7                  struct{}
	k8                  struct{}
	k9                  struct{}
)

func (e *PaymentTimeoutError) Error() string { return e.msg }
func (e *PaymentError[K]) Error() string     { return e.msg }

var errorKinds = []func(string) error{
	func(m string) error { return &PaymentError[k0]{m} },
	func(m string) error { return &PaymentError[k1]{m} },
	func(m string) error { return &PaymentError[k2]{m} },
	func(m string) error { return &PaymentError[k3]{m} },
	func(m string) error { return &PaymentError[k4]{m} },
	func(m string) error { return &PaymentError[k5]{m} },
	func(m string) error { return &PaymentError[k6]{m} },
	func(m string) error { return &PaymentError[k7]{m} },
	func(m string) error { return &PaymentError[k8]{m} },
	func(m string) error { return &PaymentError[k9]{m} },
}

// chargeCard is the one place the error happens. With BugBuster, it wraps the error with
// WithStack there, as the Go SDK's README says to: Go errors do not record where they were made.
func chargeCard(o order, n int64) error {
	message := "card processor timed out for " + o.ID
	var err error
	if kinds == 1 {
		err = &PaymentTimeoutError{message}
	} else {
		err = errorKinds[n%kinds](message)
	}
	if bbOn {
		return bugbuster.WithStack(err)
	}
	return err
}

func handleOrder(w http.ResponseWriter, r *http.Request) {
	n := served.Add(1)
	o := priceOrder(n)
	if failEvery > 0 && n%failEvery == 0 {
		if err := chargeCard(o, n); err != nil {
			// What an app's error handler does: report it, then answer 500.
			if bbOn {
				bugbuster.CaptureError(err)
			}
			if otelOn != nil {
				otelOn.recordError(r.Context(), err)
			}
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
	}
	writeJSON(w, http.StatusOK, o)
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	data, _ := json.Marshal(body)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

// --- Measuring. --------------------------------------------------------------------------------

var (
	measure   sync.Mutex
	probing   bool
	delays    []time.Duration
	peakRss   int64
	cpuAtZero time.Duration
)

// probe is the Go counterpart of Node's event-loop delay monitor: a goroutine that asks to
// sleep 1 ms and records how much later than that it woke. Work that holds up the scheduler, such
// as garbage collection or goroutines competing for the service's cores, shows up as delay. It
// also samples memory every 20 ms.
func probe() {
	for tick := 0; ; tick++ {
		started := time.Now()
		time.Sleep(time.Millisecond)
		late := max(0, time.Since(started)-time.Millisecond)
		measure.Lock()
		if probing {
			delays = append(delays, late)
		}
		if tick%20 == 0 {
			peakRss = max(peakRss, rss())
		}
		measure.Unlock()
	}
}

func cpuTime() time.Duration {
	var usage syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &usage)
	return time.Duration(usage.Utime.Nano() + usage.Stime.Nano())
}

// rss is the resident memory now, in bytes, from /proc/self/statm.
func rss() int64 {
	data, err := os.ReadFile("/proc/self/statm")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(data))
	if len(fields) < 2 {
		return 0
	}
	pages, _ := strconv.ParseInt(fields[1], 10, 64)
	return pages * int64(os.Getpagesize())
}

func control(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/__reset":
		runtime.GC()
		measure.Lock()
		cpuAtZero = cpuTime()
		delays = delays[:0]
		probing = true
		peakRss = rss()
		measure.Unlock()
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	case "/__shutdown":
		started := time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		var otelCounts any
		if bbOn {
			bugbuster.Close(ctx)
		}
		if otelOn != nil {
			otelOn.shutdown(ctx)
			otelCounts = map[string]int64{
				"ended":          otelOn.ended.Load(),
				"exported":       otelOn.exporter.exported.Load(),
				"errorsExported": otelOn.exporter.errorsExported.Load(),
			}
		}
		// Measured after the final flush: work an SDK leaves for the end is still its work.
		finalFlush := time.Since(started)
		measure.Lock()
		cpu := cpuTime() - cpuAtZero
		probing = false
		sorted := slices.Clone(delays)
		peak := max(peakRss, rss())
		measure.Unlock()
		slices.Sort(sorted)
		var p99, worst time.Duration
		if len(sorted) > 0 {
			p99 = sorted[min(len(sorted)-1, len(sorted)*99/100)]
			worst = sorted[len(sorted)-1]
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"finalFlushMs": ms(finalFlush),
			"otel":         otelCounts,
			"cpuMs":        ms(cpu),
			"loopP99Ms":    ms(p99),
			"loopMaxMs":    ms(worst),
			"peakRssMb":    float64(peak) / (1 << 20),
			"runtime":      "Go " + strings.TrimPrefix(runtime.Version(), "go"),
		})
		go func() {
			time.Sleep(50 * time.Millisecond)
			os.Exit(0)
		}()
	default:
		http.NotFound(w, r)
	}
}

func ms(d time.Duration) float64 { return float64(d) / float64(time.Millisecond) }
