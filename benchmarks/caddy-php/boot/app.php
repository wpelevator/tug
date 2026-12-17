<?php
// Synthetic "heavy bootstrap" application. boot() does the kind of work a framework or CMS repeats on
// every request unless it runs as a long-lived worker: register service definitions, wire event hooks,
// compile a routing table and load a configuration tree. It is deterministic and has no I/O, so the
// cost is CPU work that opcache cannot remove (opcache only saves compiling the PHP source).

final class Container
{
    /** @var array<string, array{class: string, deps: list<string>}> */
    public array $definitions = [];
    /** @var array<string, list<array{int, string}>> */
    public array $hooks = [];
    /** @var array<string, string> */
    public array $routes = [];
    public array $config = [];
}

function boot(): Container
{
    $app = new Container();
    for ($i = 0; $i < 1500; $i++) {
        $app->definitions["service.$i"] = [
            'class' => "App\\Module" . intdiv($i, 10) . "\\Service$i",
            'deps' => $i > 0 ? ["service." . ($i - 1), "service." . intdiv($i, 2)] : [],
        ];
        $app->hooks['hook.' . ($i % 120)][] = [$i % 20, "service.$i"];
    }
    foreach ($app->hooks as &$listeners) {
        usort($listeners, static fn(array $a, array $b): int => $a[0] <=> $b[0] ?: strcmp($a[1], $b[1]));
    }
    unset($listeners);
    for ($i = 0; $i < 400; $i++) {
        $pattern = "/api/v1/resource$i/{id}";
        $app->routes[preg_replace('#\{(\w+)\}#', '(?P<$1>[^/]+)', $pattern)] = "service." . ($i * 3);
    }
    $app->config = json_decode(
        json_encode(array_map(
            static fn(int $i): array => ['name' => "option$i", 'values' => range(0, 20), 'enabled' => $i % 2 === 0],
            range(0, 600),
        )),
        true,
        512,
        JSON_THROW_ON_ERROR,
    );
    return $app;
}

function handle(Container $app): void
{
    // One simple lookup against the booted application, like a REST read.
    $id = 421;
    $route = '/api/v1/resource' . ($id % 400) . "/$id";
    $service = null;
    foreach ($app->routes as $regex => $target) {
        if (preg_match('#^' . $regex . '$#', $route, $match)) {
            $service = $target;
            break;
        }
    }
    header('Content-Type: text/plain');
    header('Cache-Control: no-store');
    echo (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.u\Z'), "\n";
}
