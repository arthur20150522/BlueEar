using System.Buffers.Binary;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace BlueEar.Native;

internal sealed record WireMessage(int V, string Type, string? RequestId, JsonElement Payload)
{
    public string GetString(string name) =>
        Payload.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()!
            : throw new InvalidDataException($"Missing {name}.");

    public Guid GetId(string name) =>
        Guid.TryParseExact(GetString(name), "D", out var id) && id != Guid.Empty
            ? id
            : throw new InvalidDataException($"Invalid {name}.");
}

internal sealed record WireFrame(byte Kind, byte[] Body);

internal abstract class WireTransport
{
    public abstract ValueTask<WireFrame> ReadAsync(CancellationToken token);
    public abstract ValueTask WriteAsync(ReadOnlyMemory<byte> frame, CancellationToken token);
}

internal sealed class RfcommWireTransport(Stream stream) : WireTransport
{
    public override ValueTask<WireFrame> ReadAsync(CancellationToken token) => Protocol.ReadFrameAsync(stream, token);
    public override ValueTask WriteAsync(ReadOnlyMemory<byte> frame, CancellationToken token) => stream.WriteAsync(frame, token);
}

internal sealed class WebSocketWireTransport(WebSocket socket) : WireTransport
{
    public override async ValueTask<WireFrame> ReadAsync(CancellationToken token)
    {
        var buffer = new byte[Protocol.MaxFrameSize];
        var offset = 0;
        while (offset < buffer.Length)
        {
            var receive = await socket.ReceiveAsync(buffer.AsMemory(offset), token);
            if (receive.MessageType == WebSocketMessageType.Close)
            {
                if (socket.State == WebSocketState.CloseReceived)
                    await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, token);
                throw new EndOfStreamException();
            }
            if (receive.MessageType != WebSocketMessageType.Binary || receive.Count == 0)
                throw new InvalidDataException("Expected a nonempty binary WebSocket message.");
            offset += receive.Count;
            if (receive.EndOfMessage)
                return Protocol.ReadFrame(buffer.AsSpan(0, offset));
        }
        throw new InvalidDataException("WebSocket message is too large.");
    }

    public override ValueTask WriteAsync(ReadOnlyMemory<byte> frame, CancellationToken token) =>
        socket.SendAsync(frame, WebSocketMessageType.Binary, endOfMessage: true, token);
}

internal static class Protocol
{
    public const int Version = 1;
    public const byte Control = 1;
    public const byte Audio = 2;
    public const int HeaderSize = 5;
    public const int AudioHeaderSize = 32;
    private const int MaxControlSize = 16 * 1024;
    private const int MaxOpusSize = 1275;
    public const int MaxFrameSize = HeaderSize + MaxControlSize;

    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        MaxDepth = 16,
    };

    public static WireMessage ReadControl(WireFrame frame)
    {
        if (frame.Kind != Control)
            throw new InvalidDataException("Expected a control frame.");

        var message = JsonSerializer.Deserialize<WireMessage>(frame.Body, Json);
        if (message is null || message.V != Version || string.IsNullOrEmpty(message.Type)
            || message.Type.Length > 64 || message.Payload.ValueKind != JsonValueKind.Object)
            throw new InvalidDataException("Unsupported or malformed control message.");

        return message;
    }

    public static byte[] EncodeControl(string type, object payload, string? requestId = null)
    {
        var body = JsonSerializer.SerializeToUtf8Bytes(new { v = Version, type, requestId, payload }, Json);
        ValidateSize(Control, body.Length);
        var frame = new byte[HeaderSize + body.Length];
        frame[0] = Control;
        BinaryPrimitives.WriteInt32BigEndian(frame.AsSpan(1, 4), body.Length);
        body.CopyTo(frame, HeaderSize);
        return frame;
    }

    public static async ValueTask<WireFrame> ReadFrameAsync(Stream stream, CancellationToken token)
    {
        var header = new byte[HeaderSize];
        await stream.ReadExactlyAsync(header, token);
        var length = BinaryPrimitives.ReadInt32BigEndian(header.AsSpan(1, 4));
        ValidateSize(header[0], length);
        var body = new byte[length];
        await stream.ReadExactlyAsync(body, token);
        return new WireFrame(header[0], body);
    }

    public static WireFrame ReadFrame(ReadOnlySpan<byte> frame)
    {
        if (frame.Length < HeaderSize)
            throw new InvalidDataException("Truncated frame header.");

        var length = BinaryPrimitives.ReadInt32BigEndian(frame.Slice(1, 4));
        ValidateSize(frame[0], length);
        if (frame.Length != HeaderSize + length)
            throw new InvalidDataException("Incorrect frame length.");

        return new WireFrame(frame[0], frame[HeaderSize..].ToArray());
    }

    private static void ValidateSize(byte kind, int length)
    {
        var valid = kind switch
        {
            Control => length is > 0 and <= MaxControlSize,
            Audio => length is > AudioHeaderSize and <= AudioHeaderSize + MaxOpusSize,
            _ => false,
        };
        if (!valid)
            throw new InvalidDataException("Invalid frame kind or length.");
    }

    public static string EncodeSecret(ReadOnlySpan<byte> value) =>
        Convert.ToBase64String(value).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    public static byte[] DecodeSecret(string value)
    {
        if (value.Length != 43)
            throw new InvalidDataException("Invalid credential length.");
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(value.Replace('-', '+').Replace('_', '/') + "=");
        }
        catch (FormatException ex)
        {
            throw new InvalidDataException("Invalid credential encoding.", ex);
        }
        if (bytes.Length != 32 || !StringComparer.Ordinal.Equals(EncodeSecret(bytes), value))
            throw new InvalidDataException("Invalid credential encoding.");
        return bytes;
    }

    public static byte[] Mac(byte[] secret, string role, Guid pc, Guid peer, string clientNonce, string serverNonce) =>
        HMACSHA256.HashData(secret, Encoding.UTF8.GetBytes($"blueear-v1|{role}|{pc:D}|{peer:D}|{clientNonce}|{serverNonce}"));
}
