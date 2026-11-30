using System.Text;
using System.Text.Json;

namespace BlueEar.Native;

internal interface IBridgeRole : IAsyncDisposable
{
    Task<object> HandleAsync(string method, JsonElement args, CancellationToken cancellationToken);
}

internal sealed class BridgeException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}

internal static class Program
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly object OutputGate = new();
    private static bool _outputClosed;

    public static async Task<int> Main(string[] args)
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        if (args.Length != 1 || args[0] is not ("--a2dp" or "--microphone"))
        {
            Console.Error.WriteLine("Usage: BlueEar.Native.exe --a2dp|--microphone");
            return 2;
        }

        using var stopping = new CancellationTokenSource();
        Console.CancelKeyPress += (_, eventArgs) =>
        {
            eventArgs.Cancel = true;
            stopping.Cancel();
        };

        try
        {
            if (args[0] == "--a2dp")
            {
                await using var role = new A2dpRole(Emit);
                await ReadRequestsAsync(role.HandleAsync, stopping.Token);
            }
            else
            {
                await using var role = new MicRole(Emit);
                await ReadRequestsAsync(role.HandleAsync, stopping.Token);
            }

            return 0;
        }
        catch (OperationCanceledException) when (stopping.IsCancellationRequested)
        {
            return 0;
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine($"{exception.GetType().Name}: {exception.Message}");
            return 1;
        }
    }

    private static async Task ReadRequestsAsync(
        Func<string, JsonElement, CancellationToken, Task<object>> handle,
        CancellationToken cancellationToken)
    {
        while (await Console.In.ReadLineAsync(cancellationToken) is { } line)
        {
            string? id = null;
            try
            {
                if (line.Length > 65_536)
                    throw new BridgeException("invalid_request", "命令超出大小限制");

                using var document = JsonDocument.Parse(line, new JsonDocumentOptions { MaxDepth = 24 });
                var request = document.RootElement;
                id = request.ValueKind == JsonValueKind.Object ? OptionalString(request, "id") : null;
                var method = request.ValueKind == JsonValueKind.Object ? OptionalString(request, "method") : null;
                if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(method))
                    throw new BridgeException("invalid_request", "命令缺少 ID 或方法");
                if (!request.TryGetProperty("params", out var parameters) || parameters.ValueKind != JsonValueKind.Object)
                    throw new BridgeException("invalid_request", "命令参数必须是对象");

                object result = await handle(method, parameters, cancellationToken);
                Write(new { id, result });
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (BridgeException exception)
            {
                Write(new { id, error = new { code = exception.Code, message = exception.Message } });
            }
            catch (JsonException)
            {
                Write(new { id, error = new { code = "invalid_request", message = "命令格式无效" } });
            }
            catch (Exception exception)
            {
                Write(new { id, error = new { code = "operation_failed", message = exception.Message } });
            }
        }
    }

    private static string? OptionalString(JsonElement request, string field) =>
        request.TryGetProperty(field, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    private static void Emit(string name, object data) => Write(new { @event = name, data });

    private static void Write(object value)
    {
        lock (OutputGate)
        {
            if (_outputClosed)
                return;

            try
            {
                Console.WriteLine(JsonSerializer.Serialize(value, Json));
            }
            catch (IOException)
            {
                _outputClosed = true;
            }
        }
    }
}
