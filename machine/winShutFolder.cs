// Removes empty folders their owner may not list (w11194, machine/shutFolders.ts), for the Windows daemon; built by
// machine/csHelper.ts with the .NET Framework's csc (C# 5). Python's private temp folders can end up open to SYSTEM and the
// administrators only. RemoveDirectory, which node, .NET and cmd use, opens the folder with more rights than DELETE and is
// refused; opening it for DELETE alone, which full rights on the parent folder give, is not. No permission is changed.
// The file system refuses to remove a folder that holds anything, and says so: only status 0 means the folder was empty and is
// removed. FILE_DIRECTORY_FILE: a file is refused. OBJ_DONT_REPARSE, and no FILE_OPEN_REPARSE_POINT: a path with a junction or
// link anywhere in it, its last part too, is refused, not followed and not removed.
// Usage: ffshutfolder.exe   with one full path a line on stdin, UTF-8; answers one status a line, in the same order
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static class FfShutFolder
{
    [StructLayout(LayoutKind.Sequential)]
    struct UNICODE_STRING { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
    [StructLayout(LayoutKind.Sequential)]
    struct OBJECT_ATTRIBUTES { public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public uint Attributes; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService; }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_STATUS_BLOCK { public IntPtr Status; public IntPtr Information; }

    [DllImport("ntdll.dll")]
    static extern int NtOpenFile(out IntPtr handle, uint access, ref OBJECT_ATTRIBUTES attributes, out IO_STATUS_BLOCK io, uint share, uint options);
    [DllImport("ntdll.dll")]
    static extern int NtSetInformationFile(IntPtr handle, out IO_STATUS_BLOCK io, ref byte information, int length, int kind);
    [DllImport("ntdll.dll")]
    static extern int NtClose(IntPtr handle);

    const uint DELETE = 0x10000;
    const uint SHARE_ALL = 7;
    const uint FILE_DIRECTORY_FILE = 1;
    const int FileDispositionInformation = 13;
    const uint OBJ_CASE_INSENSITIVE = 0x40;
    const uint OBJ_DONT_REPARSE = 0x1000;

    static int Remove(string path)
    {
        string name = @"\??\" + path;
        UNICODE_STRING u = new UNICODE_STRING();
        u.Length = checked((ushort)(name.Length * 2));
        u.MaximumLength = checked((ushort)(name.Length * 2 + 2));
        u.Buffer = Marshal.StringToHGlobalUni(name);
        IntPtr at = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));
        try
        {
            Marshal.StructureToPtr(u, at, false);
            OBJECT_ATTRIBUTES o = new OBJECT_ATTRIBUTES();
            o.Length = Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES));
            o.ObjectName = at;
            o.Attributes = OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE;
            IntPtr handle;
            IO_STATUS_BLOCK io;
            int status = NtOpenFile(out handle, DELETE, ref o, out io, SHARE_ALL, FILE_DIRECTORY_FILE);
            if (status != 0) return status;
            byte delete = 1;
            status = NtSetInformationFile(handle, out io, ref delete, 1, FileDispositionInformation);
            int closed = NtClose(handle);
            return status != 0 ? status : closed;
        }
        finally
        {
            Marshal.FreeHGlobal(at);
            Marshal.FreeHGlobal(u.Buffer);
        }
    }

    static int Main()
    {
        TextReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        TextWriter output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        string line;
        while ((line = input.ReadLine()) != null)
        {
            if (line.Length < 4 || line[1] != ':' || line[2] != '\\') { output.WriteLine("not-a-full-path"); continue; }
            string said;
            try { said = "0x" + Remove(line).ToString("X8"); }
            catch (Exception e) { said = e.GetType().Name; }
            output.WriteLine(said);
        }
        output.Flush();
        return 0;
    }
}
